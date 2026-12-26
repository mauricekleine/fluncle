import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, StyleSheet, Text, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { Image } from "expo-image";
import { type AudioMetadata, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { type TrackListItem } from "@fluncle/contracts";
import { useRadioSlotFetcher } from "@/api/hooks";
import {
  claimAudioFocus,
  configureAudioSession,
  configureRadioAudioSession,
} from "@/audio/session";
import { CosmosBackdrop } from "@/components/cosmos-backdrop";
import { HeatButton } from "@/components/heat-button";
import { radioArtworkUrl } from "@/lib/media";
import { createRadioController, type Playhead } from "@/lib/radio-controller";
import { segmentMs } from "@/lib/radio-schedule";
import { color, font, radius } from "@/theme/tokens";

const COPY = {
  beginSubtitle: "One continuous run of findings. You drop in mid-flight, wherever I've got to.",

  empty: "Nothing logged out here yet. Quiet sector tonight.",

  loading: "Catching up to the run…",

  observing: "Observing",

  title: "Fluncle, observing",
} as const;

const CONTROLLER_TICK_MS = 250;

const SKEW_POLL_MS = 45_000;

type Phase = "idle" | "playing" | "tuning";

function lockMeta(track: TrackListItem): AudioMetadata {
  return {
    albumTitle: track.logId,
    artist: track.artists.join(", "),
    artworkUrl: track.albumImageUrl,
    title: track.title,
  };
}

export default function RadioScreen() {
  const fetchSlot = useRadioSlotFetcher();

  const [phase, setPhase] = useState<Phase>("idle");
  const [playhead, setPlayhead] = useState<Playhead | undefined>(undefined);
  const [exhausted, setExhausted] = useState(false);

  const phaseRef = useRef<Phase>(phase);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const startedSegRef = useRef(false);

  const radio = useMemo(
    () =>
      createRadioController(
        fetchSlot,
        (head) => {
          startedSegRef.current = false;
          setExhausted(false);
          setPlayhead(head);
          setPhase("playing");
        },
        () => {
          setExhausted(true);
          setPhase("playing");
        },
      ),
    [fetchSlot],
  );

  const observationUrl = playhead?.track.observationAudioUrl ?? null;
  const player = useAudioPlayer(observationUrl);
  const status = useAudioPlayerStatus(player);

  const playerRef = useRef(player);
  useEffect(() => {
    playerRef.current = player;
  }, [player]);

  const focusedRef = useRef(true);

  const begin = useCallback(() => {
    claimAudioFocus();
    configureRadioAudioSession();
    setPhase("tuning");
    void radio.tune();
  }, [radio]);

  const stop = useCallback(() => {
    radio.stop();
    playerRef.current.pause();
    playerRef.current.setActiveForLockScreen(false);
    configureAudioSession();
    startedSegRef.current = false;
    setPlayhead(undefined);
    setExhausted(false);
    setPhase("idle");
  }, [radio]);

  useEffect(() => {
    if (
      !focusedRef.current ||
      !playhead ||
      !observationUrl ||
      !status.isLoaded ||
      startedSegRef.current
    ) {
      return;
    }

    startedSegRef.current = true;

    const seg = segmentMs(playhead.track.observationDurationMs);
    const expected = radio.serverNow() - playhead.segmentStartServerMs;

    void player.seekTo(Math.max(0, Math.min(expected, seg)) / 1000);
    player.play();

    player.setActiveForLockScreen(true, lockMeta(playhead.track), { isLiveStream: true });
  }, [playhead, observationUrl, status.isLoaded, player, radio]);

  useEffect(() => {
    if (phase !== "playing" || !playhead) {
      return;
    }

    const tick = setInterval(() => {
      if (focusedRef.current) {
        void radio.tick();
      }
    }, CONTROLLER_TICK_MS);
    const poll = setInterval(() => {
      if (focusedRef.current) {
        void radio.poll();
      }
    }, SKEW_POLL_MS);

    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [phase, playhead, radio]);

  useEffect(() => {
    if (phase !== "playing") {
      return;
    }

    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active" && focusedRef.current) {
        void radio.tune();
      }
    });

    return () => sub.remove();
  }, [phase, radio]);

  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;

      if (phaseRef.current !== "idle") {
        claimAudioFocus();
        configureRadioAudioSession();
        void radio.tune();
      }

      return () => {
        focusedRef.current = false;
        radio.cancel();
        playerRef.current.pause();
        playerRef.current.setActiveForLockScreen(false);
        configureAudioSession();
      };
    }, [radio]),
  );

  if (phase === "idle") {
    return <RadioGate onBegin={begin} />;
  }

  if (exhausted) {
    return <RadioMessage onBegin={begin}>{COPY.empty}</RadioMessage>;
  }

  if (!playhead) {
    return <RadioGate loading onBegin={begin} />;
  }

  return <NowPlaying observing={status.playing} onStop={stop} track={playhead.track} />;
}

function RadioGate({ loading = false, onBegin }: { loading?: boolean; onBegin: () => void }) {
  return (
    <View style={styles.screen}>
      <CosmosBackdrop />
      <SafeAreaView style={styles.gate}>
        <Text style={[font.display, styles.gateTitle]}>{COPY.title}</Text>
        <Text style={[font.body, styles.gateSubtitle]}>{COPY.beginSubtitle}</Text>
        <View style={styles.gateAction}>
          <HeatButton
            disabled={loading}
            label={loading ? COPY.loading : "Begin"}
            onPress={onBegin}
          />
        </View>
      </SafeAreaView>
    </View>
  );
}

function RadioMessage({ children, onBegin }: { children: string; onBegin: () => void }) {
  return (
    <View style={styles.screen}>
      <CosmosBackdrop />
      <SafeAreaView style={styles.gate}>
        <Text style={[font.body, styles.gateSubtitle]} role="status">
          {children}
        </Text>
        <View style={styles.gateAction}>
          <HeatButton label="Begin" onPress={onBegin} variant="outline" />
        </View>
      </SafeAreaView>
    </View>
  );
}

function NowPlaying({
  observing,
  onStop,
  track,
}: {
  observing: boolean;
  onStop: () => void;
  track: TrackListItem;
}) {
  const reduced = useReducedMotion();
  const artwork = radioArtworkUrl(track);

  const drift = useSharedValue(0);
  useEffect(() => {
    drift.value = reduced
      ? 0
      : withRepeat(withTiming(1, { duration: 22000, easing: Easing.inOut(Easing.ease) }), -1, true);
  }, [drift, reduced]);
  const coverStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + drift.value * 0.05 }, { translateY: -drift.value * 5 }],
  }));

  return (
    <View style={styles.screen}>
      <CosmosBackdrop />
      <SafeAreaView style={styles.nowPlaying}>
        <View style={styles.stage}>
          {track.logId ? (
            <Text style={[font.numeric, styles.coordinate]}>{track.logId}</Text>
          ) : null}

          <Animated.View style={[styles.coverWrap, coverStyle]}>
            {artwork ? (
              <Image contentFit="cover" source={artwork} style={styles.cover} transition={250} />
            ) : (
              <View style={[styles.cover, styles.coverEmpty]} />
            )}
          </Animated.View>

          <Text numberOfLines={2} style={[font.title, styles.trackTitle]}>
            {track.artists.join(", ")} — {track.title}
          </Text>

          <ObservationIndicator observing={observing} reduced={reduced} />
        </View>

        <View style={styles.stopAction}>
          <HeatButton label="Stop" onPress={onStop} variant="outline" />
        </View>
      </SafeAreaView>
    </View>
  );
}

function ObservationIndicator({ observing, reduced }: { observing: boolean; reduced: boolean }) {
  const pulse = useSharedValue(0);
  useEffect(() => {
    pulse.value =
      observing && !reduced
        ? withRepeat(withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.ease) }), -1, true)
        : 0;
  }, [observing, reduced, pulse]);
  const dotStyle = useAnimatedStyle(() => ({ opacity: 0.5 + pulse.value * 0.5 }));

  return (
    <View style={styles.indicator}>
      {observing ? <Animated.View aria-hidden style={[styles.dot, dotStyle]} /> : null}
      <Text style={[font.label, styles.indicatorLabel]}>
        {observing ? COPY.observing : COPY.loading}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  coordinate: { color: color.eclipseGlow, fontSize: 15 },
  cover: {
    borderRadius: radius.lg,
    height: "100%",
    width: "100%",
  },
  coverEmpty: { backgroundColor: color.tapeBlack },
  coverWrap: {
    aspectRatio: 1,
    maxWidth: 360,
    overflow: "hidden",
    width: "82%",
  },
  dot: {
    backgroundColor: color.eclipseGold,
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  gate: { alignItems: "center", flex: 1, gap: 14, justifyContent: "center", padding: 32 },
  gateAction: { marginTop: 10, minWidth: 200 },
  gateSubtitle: { color: color.stardust, maxWidth: 320, textAlign: "center" },
  gateTitle: { color: color.starlightCream, fontSize: 30, textAlign: "center" },
  indicator: { alignItems: "center", flexDirection: "row", gap: 8, minHeight: 22 },
  indicatorLabel: { color: color.stardust, fontSize: 12, letterSpacing: 0.4 },
  nowPlaying: { flex: 1, justifyContent: "space-between", padding: 24 },
  screen: { backgroundColor: color.deepField, flex: 1 },
  stage: { alignItems: "center", flex: 1, gap: 18, justifyContent: "center" },
  stopAction: { alignSelf: "center", minWidth: 160 },
  trackTitle: { color: color.starlightCream, maxWidth: 360, textAlign: "center" },
});
