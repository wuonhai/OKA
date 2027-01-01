import React, { useState } from "react";
import { Pill, SectionGroup } from "../../design/controls.tsx";
import { useStore } from "../../store/createStore.ts";
import { deleteVaultSecret, putVaultSecret } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";

export function VaultSection() {
  const settings = useStore(settingsStore);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");

  return (
    <div className="flex flex-col gap-5">
      <div className="rounded-2xl bg-[#ededee] p-4 dark:bg-muted">
        <div className="text-sm font-semibold text-foreground">AES-256-GCM 安全凭证库</div>
        <p className="mt-1 text-xs text-muted-foreground">密钥仅加密落盘，接口永不回显明文；可覆盖写入或删除。</p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="凭证名（如 GITHUB_TOKEN）"
            className="h-9 flex-1 rounded-xl bg-background px-3 text-xs outline-none"
          />
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="密钥明文"
            className="h-9 flex-1 rounded-xl bg-background px-3 text-xs outline-none"
          />
          <Pill
            primary
            label="加密保存"
            onClick={async () => {
              if (!name.trim() || !value) return;
              if (await putVaultSecret(name.trim(), value)) {
                setName("");
                setValue("");
              }
            }}
          />
        </div>
      </div>

      <SectionGroup>
        {settings.vaultSecrets.map((s) => (
          <div key={s.name} className="flex items-center justify-between py-3">
            <span className="font-mono text-xs text-foreground">{s.name}</span>
            <Pill danger label="删除" onClick={() => void deleteVaultSecret(s.name)} />
          </div>
        ))}
        {!settings.vaultSecrets.length ? (
          <p className="py-5 text-center text-xs text-muted-foreground">暂无已保存凭证</p>
        ) : null}
      </SectionGroup>
    </div>
  );
}
