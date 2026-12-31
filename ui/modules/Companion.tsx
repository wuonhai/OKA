import { cleanup, Clipboard, effect, Scroll, signal, Text, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import {
  accountName,
  avatarSource,
  displayName,
  followsAccount,
  identityKey,
  PhotoError,
  pickAvatar,
  saveAvatar,
  saveName,
} from "../client/identity";
import type { OkaStore } from "../client/okaClient";
import { Avatar, ModalSheet, Pill, RoundButton } from "../design/controls";
import { enter, feedback, pressed } from "../design/motion";

export type CompanionPanel = "profile" | "shortcuts" | "report" | "thread";
export type ProfileEdit = "avatar" | "name";
export type Preferences = "appearance" | "models" | "channels" | "remote";

const headlines: Record<CompanionPanel, string> = {
  shortcuts: "键盘快捷键",
  profile: "助手资料",
  thread: "管理旁聊",
  report: "报告问题",
};
const shortcuts = [
  ["切换聊天", "Ctrl + J"],
  ["搜索", "Ctrl + K"],
  ["新建旁聊", "Ctrl + Shift + O"],
  ["展开或收起聊天列表", "Ctrl + B"],
  ["设置", "Ctrl + ,"],
  ["键盘快捷键", "Ctrl + /"],
  ["关闭当前面板", "Esc"],
  ["发送消息", "Enter"],
  ["换行", "Shift + Enter"],
];

function ProfileEditor(props: {
  mode: ProfileEdit | undefined;
  edit: (mode: ProfileEdit) => void;
  store: OkaStore;
  close: () => void;
  settings: () => void;
}) {
  const profile = () => props.store.bootstrap().profile;
  const editingAccount = identityKey(profile());
  effect(() => {
    if (identityKey(profile()) !== editingAccount) props.close();
  });
  const draft = signal<string>();
  const name = () => draft() ?? displayName(profile());
  const photo = signal<string>();
  const error = signal("");
  const busy = signal(false);
  let disposed = false;
  cleanup(() => { disposed = true; });

  async function commit(write: () => Promise<void>, message: string) {
    if (busy()) return;
    busy.set(true);
    error.set("");
    try {
      await write();
      if (!disposed) {
        props.close();
        props.store.showToast(message);
      }
    } catch {
      if (!disposed) error.set("无法保存到本机，请检查存储空间与权限。");
    } finally {
      if (!disposed) busy.set(false);
    }
  }

  function rename() {
    const value = name().trim();
    if (!value) return error.set("请填写名称");
    void commit(() => saveName(value), "名称已更新");
  }

  async function choosePhoto() {
    if (busy()) return;
    busy.set(true);
    error.set("");
    try {
      const chosen = await pickAvatar();
      if (chosen && !disposed) photo.set(chosen);
    } catch (reason) {
      if (!disposed) {
        error.set(reason instanceof PhotoError ? reason.message : "无法读取照片，请重新选择。");
      }
    } finally {
      if (!disposed) busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <View class="items-center gap-2 py-1">
        {props.mode === "avatar" ? (
          <View role="button" accessibilityLabel="选择照片" onPress={() => void choosePhoto()}
            style={feedback()} activeStyle={pressed()}>
            <Avatar
              size={124}
              preview={photo()}
              onPreviewError={() => {
                photo.set(undefined);
                error.set("无法显示这张照片，请重新选择。");
              }}
            />
          </View>
        ) : (
          <Avatar size={props.mode === "name" ? 76 : 110} />
        )}
        {props.mode !== "name" ? (
          <Text class="text-xl font-semibold text-foreground" style={{ numberOfLines: 1 }}>
            {displayName(profile())}
          </Text>
        ) : null}
        {!props.mode ? <Text class="text-sm text-muted-foreground">{profile().communicationStyle}</Text> : null}
      </View>
      {props.mode === "name" ? (
        <View class="gap-2">
          <Input
            autoFocus
            selectTextOnFocus
            testID="profile-name"
            accessibilityLabel="显示名称"
            placeholder="输入名称"
            maxLength={32}
            class="h-12 rounded-2xl bg-muted px-4 text-base text-foreground"
            value={name()}
            onChange={(e) => { draft.set(e.value); error.set(""); }}
            onSubmit={rename}
          />
          <Text class="px-1 text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {followsAccount() ? "当前跟随账号 · " : "账号名称 · "}{accountName(profile())}
          </Text>
        </View>
      ) : props.mode === "avatar" ? (
        <Text class="text-center text-[13px] text-muted-foreground">照片仅保存在本机，不会上传。</Text>
      ) : null}
      {error() ? <Text role="alert" class="text-sm text-destructive">{error()}</Text> : null}
      <View class="gap-2">
        {props.mode === "name" ? (
          <View class="gap-2">
            <Pill label="保存名称" primary large onPress={rename} />
            {!followsAccount() ? (
              <Pill label="恢复跟随账号" onPress={() => void commit(() => saveName(null), "已恢复跟随账号")} />
            ) : null}
          </View>
        ) : props.mode === "avatar" ? (
          <View class="gap-2">
            {photo() ? (
              <Pill label="保存头像" primary large onPress={() => void commit(() => saveAvatar(photo()!), "头像已更新")} />
            ) : null}
            <Pill label="从本机选择照片" primary={!photo()} large icon="photo" onPress={() => void choosePhoto()} />
            {avatarSource() ? (
              <Pill label="恢复默认头像" onPress={() => void commit(() => saveAvatar(null), "已恢复默认头像")} />
            ) : null}
          </View>
        ) : (
          <View class="gap-2">
            <Pill label="更换头像" onPress={() => props.edit("avatar")} />
            <Pill label="修改名称" onPress={() => props.edit("name")} />
            <Pill label="设置" onPress={props.settings} />
          </View>
        )}
      </View>
    </View>
  );
}

export function Companion(props: {
  panel: CompanionPanel;
  initialEdit?: ProfileEdit;
  store: OkaStore;
  threadId: string;
  close: () => void;
  settings: (section: Preferences) => void;
  deleteThread: () => void;
  confirmDelete: boolean;
}) {
  const store = props.store;
  const title = signal(store.threads().find((t) => t.id === props.threadId)?.title ?? "");
  const deleting = signal(props.confirmDelete);
  const entrance = enter("dialog");
  const report = signal("");
  const rename = () => {
    if (!title().trim()) return store.showToast("请填写旁聊名称");
    store.renameThread(props.threadId, title().trim());
    props.close();
  };
  const copy = async (text: string) => {
    try {
      const status = await Clipboard.writeText(text);
      store.showToast(status === "failed" ? "复制失败，请检查剪贴板权限" : "已复制到剪贴板");
    } catch {
      store.showToast("无法复制到剪贴板");
    }
  };
  const edit = signal<ProfileEdit | undefined>(props.initialEdit);
  const heading = () => props.panel === "profile" && edit()
    ? edit() === "name" ? "修改名称" : "更换头像"
    : headlines[props.panel];
  return (
    <ModalSheet
      testID="companion-panel"
      accessibilityLabel={heading()}
      role={props.panel === "thread" && deleting() ? "alertdialog" : "dialog"}
      onCancel={props.close}
      animation="none"
      backdropClass="bg-black/10"
      backdropStyle={enter("scrim")}
      class="m-auto w-[92%] max-w-[420px] gap-4 rounded-[30px] bg-background p-6 shadow-2xl"
      style={{ ...entrance, maxHeight: windowSize().height - 32 }}
    >
      <View class="flex-row items-center justify-between">
        <Text class="text-lg font-bold text-foreground">{heading()}</Text>
        <RoundButton icon="close" label="关闭窗口" size={28} glyph={14} elevated onPress={props.close} />
      </View>
      <Scroll>
          {props.panel === "shortcuts"
            ? shortcuts.map(([name, k]) => (
                <View class="h-11 flex-row items-center justify-between">
                  <Text class="text-sm text-foreground">{name}</Text>
                  <Text class="rounded-lg bg-muted px-2 py-1 text-[13px] text-muted-foreground">{k}</Text>
                </View>
              ))
            : null}
          {props.panel === "profile" ? (
            <ProfileEditor
              mode={edit()}
              edit={(mode) => edit.set(mode)}
              store={store}
              close={props.close}
              settings={() => props.settings("appearance")}
            />
          ) : null}
          {props.panel === "thread" ? (
            deleting() ? (
              <View class="gap-4">
                <Text class="text-[15px] text-foreground">
                  确定删除这个旁聊及其中的所有消息吗？删除后无法恢复。
                </Text>
                <Pill
                  label="取消"
                  onPress={() => {
                    if (store.isLegacyReadOnlyThread(props.threadId)) props.close();
                    else deleting.set(false);
                  }}
                />
                <View role="button" onPress={props.deleteThread} class="rounded-full bg-destructive p-3">
                  <Text class="text-center text-sm font-semibold text-destructive-foreground">确认删除</Text>
                </View>
              </View>
            ) : (
              <View class="gap-4">
                <Input
                  autoFocus
                  testID="thread-name"
                  class="h-11 rounded-xl bg-muted px-3 text-base text-foreground"
                  value={title()}
                  onChange={(e) => title.set(e.value)}
                  onSubmit={rename}
                />
                <Pill label="保存名称" large primary onPress={rename} />
                <View role="button" onPress={() => deleting.set(true)} class="p-1">
                  <Text class="text-center text-sm text-destructive">删除旁聊</Text>
                </View>
              </View>
            )
          ) : null}
          {props.panel === "report" ? (
            <View class="gap-3">
              <Input
                autoFocus
                testID="issue"
                placeholder="描述遇到的问题和重现步骤"
                multiline
                class="h-[116px] rounded-xl bg-muted p-3 text-[15px] text-foreground"
                value={report()}
                onChange={(e) => report.set(e.value)}
              />
              <Text class="text-[13px] leading-5 text-muted-foreground">
                生成包含版本和连接状态的报告，复制后可自行分享给开发者。
              </Text>
              <Pill
                label="复制问题报告"
                icon="copy"
                primary
                large
                onPress={() =>
                  void copy(
                    [
                      "oka " + store.bootstrap().version,
                      store.connected() ? "已连接" : "离线",
                      report(),
                    ].join("\n"),
                  )
                }
              />
            </View>
          ) : null}
        </Scroll>
    </ModalSheet>
  );
}
