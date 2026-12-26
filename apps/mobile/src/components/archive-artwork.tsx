import { useState } from "react";
import { PixelRatio, StyleSheet } from "react-native";
import { Image } from "expo-image";
import { archiveArtworkUrl } from "@/lib/media";
import { color, radius } from "@/theme/tokens";

const SIZE = 56;

export const archiveArtworkStyles = StyleSheet.create({
  art: {
    borderColor: color.dustLine,
    borderRadius: radius.artwork,
    borderWidth: 1,
    height: SIZE,
    width: SIZE,
  },
});

export function ArchiveArtwork({ source }: { source?: string | null }) {
  const [failed, setFailed] = useState<string>();
  const original = source ?? undefined;
  const thumbnail = archiveArtworkUrl(original, PixelRatio.getPixelSizeForLayoutSize(SIZE));
  const showThumbnail = thumbnail !== original && thumbnail !== failed;

  return (
    <Image
      key={thumbnail}
      source={showThumbnail ? thumbnail : original}
      onError={showThumbnail ? () => setFailed(thumbnail) : undefined}
      style={archiveArtworkStyles.art}
      contentFit="cover"
      transition={200}
    />
  );
}
