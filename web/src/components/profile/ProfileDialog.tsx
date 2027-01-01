import React, { useRef, useState } from "react";
import { Avatar, ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import {
  avatarSource,
  displayName,
  fileToAvatarDataUrl,
  followsAccount,
  identityKey,
  saveAvatar,
  saveName,
} from "../../lib/identity.ts";
import { authStore, getExplicitAccountScope } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { showToast } from "../../store/uiStore.ts";

export function ProfileDialog({ onClose }: { onClose: () => void }) {
  const auth = useStore(authStore);
  const scope = getExplicitAccountScope(auth);
  const profile = auth.bootstrap.profile;
  const key = identityKey(profile, scope);

  const [name, setName] = useState(displayName(profile, scope));
  const [preview, setPreview] = useState<string | undefined>(undefined);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return showToast("请输入名称");
    saveName(trimmed, key);
    if (preview) saveAvatar(preview, key);
    showToast("助手资料已更新");
    onClose();
  };

  return (
    <ModalShell label="助手资料" onClose={onClose} className="max-w-[380px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h2 className="text-base font-semibold text-foreground">助手资料</h2>
        <RoundButton icon="close" label="关闭" onClick={onClose} />
      </div>

      <div className="flex flex-col items-center gap-4 p-6">
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            try {
              setPreview(await fileToAvatarDataUrl(f));
            } catch (err) {
              showToast(err instanceof Error ? err.message : "图片读取失败");
            }
          }}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="cursor-pointer rounded-full transition hover:opacity-90"
          title="点击更换本机头像"
        >
          <Avatar size={88} src={avatarSource(profile, scope)} preview={preview} />
        </button>

        <div className="flex gap-2">
          <Pill label="更换头像" onClick={() => fileRef.current?.click()} />
          {avatarSource(profile, scope) || preview ? (
            <Pill
              label="恢复默认"
              onClick={() => {
                setPreview(undefined);
                saveAvatar(null, key);
                showToast("已恢复默认头像");
              }}
            />
          ) : null}
        </div>

        <label className="flex w-full flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">显示名称（仅保存在当前账号本机）</span>
          <input
            value={name}
            maxLength={32}
            onChange={(e) => setName(e.target.value)}
            className="h-10 rounded-xl bg-muted px-3 text-sm text-foreground outline-none ring-primary/40 focus:ring-2"
          />
        </label>

        {!followsAccount(profile, scope) ? (
          <button
            type="button"
            onClick={() => {
              saveName(null, key);
              setName(profile.userName !== "你" ? profile.userName : profile.assistantName || "oka");
              showToast("已恢复跟随账号名称");
            }}
            className="cursor-pointer text-xs text-primary hover:underline"
          >
            恢复跟随账号名称
          </button>
        ) : null}

        <div className="flex w-full justify-end gap-2 pt-2">
          <Pill label="取消" onClick={onClose} />
          <Pill primary label="保存" onClick={handleSave} />
        </div>
      </div>
    </ModalShell>
  );
}
