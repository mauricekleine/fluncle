import { type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { type SearchEntity } from "@fluncle/contracts/orpc";
import { openExternalUrl } from "@/lib/open-external-url";
import { entityWebPath } from "@/lib/search-state";
import { API_BASE } from "@/config";
import { ArchiveArtwork, archiveArtworkStyles } from "@/components/archive-artwork";
import { color, font } from "@/theme/tokens";

const KIND_NOUN: Record<SearchEntity["kind"], string> = {
  album: "album",
  artist: "artist",
  galaxy: "galaxy",
  label: "label",
  mixtape: "mixtape",
};

export function EntityRow({
  entity,
  isLast,
}: {
  entity: SearchEntity;
  isLast?: boolean;
}): ReactNode {
  const noun = KIND_NOUN[entity.kind];

  return (
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={`Open the ${noun} ${entity.name} on the web`}
      onPress={() => openExternalUrl(`${API_BASE}${entityWebPath(entity)}`)}
    >
      {({ pressed }) => (
        <View style={[styles.row, isLast ? styles.lastRow : null, pressed ? styles.pressed : null]}>
          {entity.imageUrl ? (
            <ArchiveArtwork source={entity.imageUrl} />
          ) : (
            <View style={[archiveArtworkStyles.art, styles.artEmpty]} />
          )}
          <View style={styles.content}>
            <Text style={[font.title, styles.name]} numberOfLines={1} ellipsizeMode="tail">
              {entity.name}
            </Text>
          </View>
          <Ionicons
            name="open-outline"
            size={16}
            color={color.stardust}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          />
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  artEmpty: { backgroundColor: color.dustVeil },
  content: { flex: 1 },
  lastRow: { borderBottomColor: "transparent" },
  name: { color: color.starlightCream },
  pressed: { backgroundColor: color.goldVeil },
  row: {
    alignItems: "center",
    borderBottomColor: color.dustLine,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
});
