import { expect, open, test } from "nsh/test";

test("安全区和软键盘只占一份空间，收起键盘恢复四项导航", async () => {
  for (const platform of ["ios", "android", "web", "windows"] as const) {
    const app = await open("./App.tsx", { platform, width: 390, height: 844, network: {},
      safeArea: {top: 48, bottom: 30}, reducedMotion: true });
    const bottom = () => {
      const frame = app.layout("id:composer-shell")!;
      return frame.y + frame.height;
    };
    expect(app.layout("聊天列表")!.y).toBe(60);
    expect(bottom()).toBe(844 - 30 - 64);
    await app.setKeyboardHeight(300);
    await app.type("composer", "小屏测试");
    expect(app.shows("id:bottom-nav")).toBe(false);
    expect(bottom()).toBe(844 - 300 - 10);
    await app.setKeyboardHeight(0);
    expect(bottom()).toBe(844 - 30 - 64);
    expect(app.value("composer")).toBe("小屏测试");
    expect(app.shows("id:bottom-goals")).toBe(true);
  }
});

test("左边缘横滑可以拉出抽屉，纵向阅读和反向轻扫互不干扰", async () => {
  const app = await open("./App.tsx", { width: 390, height: 844, platform: "android", network: {} });
  const swipe = (x: number, y: number, dx: number, dy: number) => app.touch([{id:1,actions:[
    { type: "down", target: "id:pane-foreground", position: {x,y} },
    { type: "move", position: {x:x+dx/5,y:y+dy/5} },
    { type: "move", position: {x:x+dx*0.5,y:y+dy*0.5} },
    { type: "move", position: {x:x+dx,y:y+dy} },
    { type: "up" },
  ]}]);
  await swipe(12,300,16,180);
  expect(app.shows("id:mobile-drawer")).toBe(false);
  await swipe(12,300,240,12);
  await app.wait(340);
  expect(app.shows("id:mobile-drawer")).toBe(true);
  await app.press("收起");
  await app.waitFor("id:mobile-drawer",{state:"gone"});
});


test("360 宽度下目标标题、顶部菜单和首行工具在四端对齐", async () => {
  for (const platform of ["windows", "android", "web", "ios"] as const) {
    const app = await open("./App.tsx", { network: {}, platform, width: 360, height: 744, reducedMotion: true });
    await app.press("目标");
    expect(app.layout("管理目标")).toMatchObject({ x: 296, y: 12, width: 48, height: 48 });
    expect(app.layout("text:目标")).toMatchObject({ x: 16, y: 140 });
    expect(app.layout("添加目标")).toMatchObject({ x: 320, y: 192 });
    expect(app.layout("管理目标 确认 oka v0.1 NSH 视觉 Token 与四端布局")).toMatchObject({ x: 320, y: 236 });
    expect(app.texts()).not.toContain("创建目标");
  }
});


test("连续缩放经过导航断点时只显示一套入口，并保留同一个草稿", async () => {
  const app = await open("./App.tsx", {
    width: 1280, height: 760, platform: "web", network: {}, reducedMotion: true,
  });
  await app.type("composer", "待补充日期");
  for (const width of [960, 959, 720, 719, 390, 320, 480, 719, 720, 880, 964, 1380]) {
    await app.setViewport(width, 760);
    const phone = width < 720;
    expect(app.shows("id:bottom-nav")).toBe(phone);
    expect(app.shows("id:rail-chat")).toBe(!phone);
    expect(app.shows("主聊天")).toBe(width >= 960);
    expect(app.value("composer")).toBe("待补充日期");
    if (phone) {
      const compose = app.layout("id:composer-shell")!;
      expect(compose.width).toBe(width - 32);
      expect(compose.y + compose.height).toBe(app.layout("id:bottom-nav")!.y);
      expect(app.layout("id:bottom-library")!.x).toBeLessThan(width);
    }
  }
});

test("设备横屏含安全区时依据实际可用宽度选择底栏，输入框不碰屏幕切口", async () => {
  const app = await open("./App.tsx", {
    width: 766, height: 390, safeArea: { left: 44, right: 44, bottom: 20 },
    platform: "ios", network: {}, reducedMotion: true,
  });
  const input = app.layout("id:composer-shell")!;
  expect(input.x).toBe(60);
  expect(input.x + input.width).toBe(706);
  const nav = app.layout("id:bottom-nav")!;
  expect(nav.height).toBe(52);
  expect(nav.y + nav.height).toBe(390 - 20);
  expect(input.y + input.height).toBe(nav.y);
  expect(app.shows("id:bottom-nav")).toBe(true);
  await app.press("id:bottom-goals");
  expect(app.shows("添加目标")).toBe(true);
  await app.press("添加目标");
  expect(app.value("composer")).toBe("帮我添加目标：");
});

test("横屏预览的返回和原消息按钮避开左右屏幕切口", async () => {
  const app = await open("./App.tsx", {
    width: 812, height: 375, safeArea: { left: 44, right: 44, bottom: 20 },
    platform: "ios", network: {}, reducedMotion: true,
  });
  await app.press("id:bottom-library");
  await app.press("Q4 运营复盘报告.pdf");
  await app.waitFor("关闭预览");
  expect(app.layout("关闭预览")!.x).toBeGreaterThanOrEqual(44);
  const menu = app.layout("预览选项")!;
  expect(menu.x + menu.width).toBeLessThanOrEqual(812 - 44);
});
