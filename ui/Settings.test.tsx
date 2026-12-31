import { expect, open, test } from "nsh/test";

test("设置恢复外观，更新字体大小，切换页面保留记忆草稿", async () => {
  const app = await open("./App.tsx", {network:{},width: 1200, height: 900, storage: { "oka.theme": "dark" } });
  await app.keyboard.press("mod+,");
  await app.scroll("settings-content", 260);
  expect(app.texts()).toContain("深色");
  await app.press("选择主题外观");
  await app.press("浅色");
  expect(app.storage()["oka.theme"]).toBe("light");
  await app.press("选择字体大小");
  await app.press("大");
  expect(app.storage()["oka.fontScale"]).toBe("1.1");
  await app.scroll("settings-nav", 200);
  await app.press("透明记忆");
  await app.type("memory-content", "周报按日期排列");
  await app.scroll("settings-nav", -200);
  await app.press("连接器");
  await app.scroll("settings-nav", 200);
  await app.press("透明记忆");
  expect(app.value("memory-content")).toContain("周报按日期排列");
  await app.press("保存并打快照");
  expect(app.texts()).toContain("已保存");
  await app.press("关闭设置");
});

test("通用页、模拟偏好与帮助入口", async () => {
  const app = await open("./App.tsx", { network: {}, width: 1200, height: 900, reducedMotion: true });
  await app.keyboard.press("mod+,");
  expect(app.texts()).toContain("输入缓存命中率");
  expect(app.texts()).toContain("输出占总用量");
  await app.press("语言");
  expect(app.texts()).toContain("界面语言");
  await app.press("返回通用");
  await app.press("查看浏览器插件");
  await app.press("切换 浏览器插件");
  expect(app.texts()).toContain("已加入示例页面摘要");
  expect(app.texts()).not.toContain("声音和虚拟形象");
  for (const label of ["文件系统访问权限", "语音输入", "钱包", "安全存储", "数据控制"]) {
    await app.press("id:settings-nav >> " + label);
    expect(app.texts()).toContain("模拟预览");
  }
  await app.press("浏览器");
  expect(app.texts()).toContain("已加入示例页面摘要");
  await app.scroll("settings-nav", 180);
  await app.press("帮助与支持");
  expect(app.texts()).toContain("重新连接");
  await app.press("退出设置");
});

test("桌面端从通用设置直达设备，预览并刷新配对码", async () => {
  const app = await open("./App.tsx", { network: {}, width: 1200, height: 900 });
  expect(app.layout("在其他设备上使用")).toBe(null);
  await app.keyboard.press("mod+,");
  await app.press("查看设备");
  await app.press("在其他设备上使用");
  expect(app.texts()).toContain("手动配对码：OKA-7492-3810");
  await app.press("重新生成配对码");
  expect(app.texts()).toContain("复制配对码");
  await app.press("关闭设置");
});

test("窄屏可在设置目录中进入设备并预览配对码", async () => {
  const app = await open("./App.tsx", {network:{},width: 360, height: 700 });
  await app.keyboard.press("mod+,");
  await app.press("设置目录");
  await app.press("设备");
  await app.press("在其他设备上使用");
  expect(app.texts()).toContain("手动配对码：OKA-7492-3810");
  await app.press("关闭设置");
});

test("模型配置弹窗中已选模型标签的移除与设为主模型按钮满足 24px 最小触控尺寸", async () => {
  const app = await open("./App.tsx", { network: {}, width: 1200, height: 900, reducedMotion: true });
  await app.keyboard.press("mod+,");
  await app.press("模型中心");
  await app.press("id:open-byok-modal");
  await app.waitFor("id:byok-modal");
  await app.clear("id:byok-model-id");
  await app.type("id:byok-model-id", "gpt-4.1");
  await app.press("添加模型");
  await app.type("id:byok-model-id", "deepseek-reasoner");
  await app.press("添加模型");
  const primaryBtn = app.layout("设为主模型 gpt-4.1")!;
  const removeBtn = app.layout("移除模型 gpt-4.1")!;
  expect(removeBtn.width).toBe(24);
  expect(removeBtn.height).toBe(24);
  expect(primaryBtn.height).toBeGreaterThanOrEqual(24);
  expect(removeBtn.x).toBeGreaterThanOrEqual(primaryBtn.x + primaryBtn.width + 6);
  await app.press("移除模型 gpt-4.1");
  expect(app.layout("移除模型 gpt-4.1")).toBe(null);
});
