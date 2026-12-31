import { Scroll, signal, Text, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { Avatar, ink, secondary } from "../design/controls";
import { Icon } from "../design/icons";
import { enter, feedback, pressed } from "../design/motion";

export function AuthGate(props: { store: OkaStore }) {
  const { store } = props;
  const username = signal("");
  const password = signal("");
  const serverUrl = signal(store.baseUrl());
  const showServer = signal(false);
  const busy = signal(false);

  const submitLogin = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      await store.login(username(), password(), showServer() ? serverUrl() : undefined);
    } finally {
      busy.set(false);
    }
  };

  const skip = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      if (showServer()) {
        const ok = await store.setServerUrl(serverUrl());
        if (!ok) {
          store.authError.set("请输入有效的服务地址（http:// 或 https://）");
          return;
        }
      }
      await store.skipToByok();
    } finally {
      busy.set(false);
    }
  };

  const compact = () => windowSize().width < 520;

  return (
    <View testID="auth-gate" class="flex-1 bg-background">
      <Scroll class="flex-1" contentClass="grow items-center justify-center px-4 py-8" keyboardShouldPersistTaps="handled">
        <View
          style={enter("dialog")}
          class={
            compact()
              ? "w-full max-w-[400px] gap-5 rounded-[28px] border border-border bg-card p-6 shadow-xl"
              : "w-full max-w-[420px] gap-6 rounded-[30px] border border-border bg-card p-8 shadow-xl"
          }
        >
          <View class="items-center gap-2.5">
            <Avatar size={64} />
            <Text class="text-[22px] font-bold text-foreground">登录 oka</Text>
            <Text class="text-center text-sm leading-5 text-muted-foreground">
              登录账号以同步云端会话与资源，或跳过登录使用本机 BYOK 模式
            </Text>
          </View>

          <View class="gap-3">
            <View class="gap-1.5">
              <Text class="px-1 text-xs font-medium text-muted-foreground">用户名</Text>
              <Input
                testID="auth-username"
                accessibilityLabel="用户名"
                placeholder="请输入用户名"
                autoCapitalize="none"
                autoCorrect={false}
                value={username()}
                onChange={(e) => {
                  username.set(e.value);
                  if (store.authError()) store.authError.set(null);
                }}
                onSubmit={() => void submitLogin()}
                class="h-11 rounded-2xl bg-muted px-4 text-[15px] text-foreground"
              />
            </View>

            <View class="gap-1.5">
              <Text class="px-1 text-xs font-medium text-muted-foreground">密码</Text>
              <Input
                testID="auth-password"
                accessibilityLabel="密码"
                placeholder="请输入密码"
                masked
                value={password()}
                onChange={(e) => {
                  password.set(e.value);
                  if (store.authError()) store.authError.set(null);
                }}
                onSubmit={() => void submitLogin()}
                class="h-11 rounded-2xl bg-muted px-4 text-[15px] text-foreground"
              />
            </View>

            <View class="gap-2 pt-1">
              <View
                role="button"
                accessibilityLabel="服务器地址设置"
                onPress={() => {
                  if (!showServer()) serverUrl.set(store.baseUrl());
                  showServer.update((v) => !v);
                }}
                style={feedback()}
                activeStyle={pressed()}
                class="flex-row items-center justify-between rounded-xl px-1 py-1 hover:opacity-80"
              >
                <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {"服务地址：" + store.baseUrl()}
                </Text>
                <View class="flex-row items-center gap-1">
                  <Text class="text-xs font-medium text-[#0564c9] dark:text-[#73aeff]">
                    {showServer() ? "收起" : "更改"}
                  </Text>
                  <Icon name={showServer() ? "chevronDown" : "chevronRight"} size={13} color={secondary()} />
                </View>
              </View>

              {showServer() ? (
                <Input
                  testID="auth-server-url"
                  accessibilityLabel="服务器地址"
                  placeholder="http://127.0.0.1:7788"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={serverUrl()}
                  onChange={(e) => {
                    serverUrl.set(e.value);
                    if (store.authError()) store.authError.set(null);
                  }}
                  class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
                />
              ) : null}
            </View>
          </View>

          {store.authError() ? (
            <View class="rounded-xl bg-destructive/10 px-3.5 py-2.5">
              <Text testID="auth-error" role="alert" class="text-center text-sm text-destructive">
                {store.authError()}
              </Text>
            </View>
          ) : null}

          <View class="gap-2.5">
            <View
              role="button"
              testID="auth-login-btn"
              accessibilityLabel="登录账号"
              disabled={busy()}
              onPress={() => void submitLogin()}
              style={feedback()}
              activeStyle={pressed()}
              class="h-11 items-center justify-center rounded-full bg-primary hover:opacity-90 disabled:opacity-50"
            >
              <Text class="text-[15px] font-semibold text-white">
                {busy() ? "登录中…" : "登录账号"}
              </Text>
            </View>

            <View
              role="button"
              testID="auth-skip-btn"
              accessibilityLabel="跳过登录"
              disabled={busy()}
              onPress={() => void skip()}
              style={feedback()}
              activeStyle={pressed()}
              class="h-11 flex-row items-center justify-center gap-2 rounded-full border border-border bg-background hover:bg-muted disabled:opacity-50"
            >
              <Icon name="cpu" size={16} color={ink()} />
              <Text class="text-sm font-medium text-foreground">跳过登录（离线 BYOK 模式）</Text>
            </View>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
