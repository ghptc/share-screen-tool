// The bot has Discord Gateway and command privileges. It never signs media tokens.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	dg "github.com/bwmarrin/discordgo"
	"github.com/ghptc/whiterun-live/backend/internal/config"
	"github.com/ghptc/whiterun-live/backend/internal/discord"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	fatal := func(code string) {
		slog.Error("bot_health", "code", code)
		os.Exit(1)
	}
	if err := config.ApplyLegacyEnvironment("ENV"); err != nil {
		fatal("configuration_invalid")
	}
	if !discord.PrivateProfile() {
		fatal("profile_invalid")
	}
	dir, err := discord.NewDirectory(os.Getenv("DISCORD_ROOM_KEY"), os.Getenv("DISCORD_CHANNELS"))
	if err != nil {
		fatal("configuration_invalid")
	}
	token, key, origin := os.Getenv("DISCORD_BOT_TOKEN"), os.Getenv("DISCORD_VOICE_KEY"), os.Getenv("APP_ORIGIN")
	u, err := url.Parse(origin)
	if len(key) < 32 || !discord.IndependentCredentials(token, key, os.Getenv("DISCORD_ROOM_KEY")) || err != nil || u.Host == "" || u.User != nil || u.Scheme != "https" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		fatal("credentials_or_origin_invalid")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var current *discord.Gateway
	var mu sync.RWMutex
	var session *dg.Session
	lookup := func(guild, user string) (discord.Presence, bool) {
		mu.RLock()
		s, gateway := session, current
		mu.RUnlock()
		if s == nil {
			return discord.Presence{}, false
		}
		s.RLock()
		ack := s.LastHeartbeatAck
		s.RUnlock()
		return gateway.Lookup(guild, user, ack)
	}
	addr := os.Getenv("DISCORD_VOICE_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8091"
	}
	server := http.Server{Addr: addr, Handler: discord.VoiceHandler(key, lookup), ReadTimeout: 4 * time.Second, WriteTimeout: 4 * time.Second, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("bot_health", "code", "voice_listener_failed")
			stop()
		}
	}()
	defer server.Close()
	for ctx.Err() == nil {
		s, err := dg.New("Bot " + token)
		if err != nil {
			fatal("gateway_configuration_invalid")
		}
		s.Identify.Intents = dg.IntentsGuilds | dg.IntentsGuildVoiceStates
		// SDK diagnostics can include raw interaction payloads. Report failures
		// here without the provider's payload, request URL or credentials.
		s.LogLevel = -1
		gateway := new(discord.Gateway)
		gatewayID := rand.Text()
		s.SyncEvents = true
		s.ShouldReconnectOnError = false
		s.StateEnabled = false
		disconnected := make(chan struct{}, 1)
		invalid := make(chan struct{})
		var once sync.Once
		failed := func() { once.Do(func() { gateway.Offline(); close(invalid) }) }
		s.AddHandler(func(_ *dg.Session, _ *dg.Disconnect) {
			gateway.Suspend()
			slog.Info("discord_gateway", "code", "disconnected", "gateway", gatewayID)
			select {
			case disconnected <- struct{}{}:
			default:
			}
		})
		s.AddHandler(func(s *dg.Session, e *dg.Event) {
			if !gateway.Observe(e) {
				slog.Warn("discord_gateway", "code", "session_invalid", "gateway", gatewayID)
				failed()
				return
			}
			if cmd, ok := e.Struct.(*dg.InteractionCreate); ok {
				go func() {
					reply := liveCommand(cmd.Interaction, dir, origin, lookup)
					if reply == nil {
						return
					}
					if err := s.InteractionRespond(cmd.Interaction, reply); err != nil {
						slog.Warn("discord_command", "code", "response_failed")
					}
				}()
			}
		})
		mu.Lock()
		session, current = s, gateway
		mu.Unlock()
		registered := false
		delay := time.Second
		failedOpens := 0
	connection:
		for ctx.Err() == nil {
			if err = s.Open(); err == nil {
				failedOpens = 0
				slog.Info("discord_gateway", "code", "connected", "gateway", gatewayID)
				if !registered {
					app, err := s.User("@me")
					if err == nil {
						for _, g := range dir.Guilds() {
							if _, e := s.ApplicationCommandCreate(app.ID, g, &dg.ApplicationCommand{Name: "live", Description: "Watch or share in your current voice channel"}); e != nil {
								slog.Warn("discord_command", "code", "registration_failed")
							}
						}
						registered = true
					}
				}
				select {
				case <-ctx.Done():
					break connection
				case <-invalid:
					break connection
				case <-disconnected:
				}
				delay = time.Second
			} else {
				slog.Warn("discord_gateway", "code", "open_failed", "gateway", gatewayID)
				failedOpens++
				if failedOpens >= 3 {
					break connection
				} // A non-resumable session needs a fresh Identify.
			}
			select {
			case <-ctx.Done():
				break connection
			case <-invalid:
				break connection
			case <-time.After(delay):
			}
			delay = min(30*time.Second, delay*2)
		}
		gateway.Offline()
		mu.Lock()
		session = nil
		mu.Unlock()
		s.Close()
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
		}
	}
}

func liveCommand(i *dg.Interaction, dir *discord.Directory, origin string, lookup func(string, string) (discord.Presence, bool)) *dg.InteractionResponse {
	if i == nil || i.Type != dg.InteractionApplicationCommand {
		return nil
	}
	command, ok := i.Data.(dg.ApplicationCommandInteractionData)
	if !ok || command.Name != "live" {
		return nil
	}
	var presence discord.Presence
	var present bool
	if i.GuildID != "" && i.Member != nil && i.Member.User != nil {
		presence, present = lookup(i.GuildID, i.Member.User.ID)
	}
	link := discord.LiveReply(dir, origin, i.GuildID, presence, present)
	data := &dg.InteractionResponseData{Content: link, AllowedMentions: &dg.MessageAllowedMentions{}}
	if !strings.HasPrefix(link, "Watch or share:") {
		data.Flags = dg.MessageFlagsEphemeral
	}
	return &dg.InteractionResponse{Type: dg.InteractionResponseChannelMessageWithSource, Data: data}
}
