import { resource, Text, View } from "nsh";
import type { OkaStore } from "../client/okaClient";
import { secondary } from "../design/controls";
import { Icon } from "../design/icons";
import type { Artifact } from "../protocol/types";

export function ArtifactThumbnail(props: { store: OkaStore; file: Artifact | undefined; title: string }) {
  const artifact = () => props.file;
  const title = () => props.title;
  const media = () => artifact()?.kind === "image" || artifact()?.kind === "video";
  const preview = resource(
    () => (media() ? undefined : artifact()),
    (a) => props.store.previewArtifact(a),
  );
  const sheet = () => preview()?.sheet;
  return (
    <View class="flex-1 overflow-hidden">
      {media() ? (
        <View class="flex-1 items-center justify-center rounded-xl bg-muted">
          <Icon name={artifact()?.kind === "image" ? "photo" : "video"} size={36} color={secondary()} />
          <Text class="mt-2 text-[11px] text-muted-foreground">
            {artifact()?.mime} · {((artifact()?.size ?? 0) / 1048576).toFixed(1)} MB
          </Text>
        </View>
      ) : sheet() ? (
        <View>
          {[sheet()!.headers, ...sheet()!.rows].slice(0, 8).map((row, i) => (
            <View class={i === 0 ? "flex-row bg-[#e4f1eb]" : "flex-row border-b border-[#ededed]"}>
              {row.map((s) => (
                <Text class="flex-1 px-1 py-1 text-[8px] text-[#292929]" style={{ numberOfLines: 1 }}>
                  {s}
                </Text>
              ))}
            </View>
          ))}
        </View>
      ) : (
        <View class="gap-2">
          <Text class="text-[11px] font-bold text-[#171819]">{title().replace(/\.[^.]+$/, "")}</Text>
          <Text class="text-[9px] leading-[14px] text-[#353638]" style={{ numberOfLines: 8 }}>
            {preview()
              ?.text?.split("\f")[0]
              .replace(/^# .+\n+/, "") ||
              artifact()?.taskTitle ||
              ""}
          </Text>
        </View>
      )}
    </View>
  );
}
