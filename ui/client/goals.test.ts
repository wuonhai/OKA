import { expect, test } from "nsh/test";
import {
  addGoalDraft, continueGoalPrompt, editQuestion, goalDraft, parseGoalEdit, parseGoalPrompt,
  parseGoalRequest, renameGoalDraft, subGoalDraft,
} from "./goals";

test("口述添加、重命名和拆解目标，提问或取消不执行", () => {
  for (const text of ["帮我加个目标：每天走路", "设一个目标，每天走路。", "我的目标是每天走路",
    "把每天走路列为目标", "请添加一个目标叫「每天走路」", "帮我把每天走路加到目标里"])
    expect(parseGoalPrompt(text)?.todo?.title).toBe("每天走路");
  for (const text of ["给每天走路加个子任务：买鞋", "在目标「每天走路」下面添加子目标 买鞋。", subGoalDraft("每天走路") + "买鞋"])
    expect(parseGoalEdit(text)).toEqual({ kind: "child", target: "每天走路", title: "买鞋" });
  for (const text of ["把每天走路这个目标改成健走", renameGoalDraft("每天走路") + "健走"])
    expect(parseGoalEdit(text)).toEqual({ kind: "rename", target: "每天走路", title: "健走" });
  for (const text of ["不要创建目标：跑步", "添加目标有什么用", "添加目标怎么操作", "添加目标：跑步吗？",
    "不要给健走加个子目标：买鞋", "把目标健走改成跑步吗", "添加目标：每天25点提醒我喝水"]) {
    expect(parseGoalPrompt(text)?.todo).toBe(undefined);
    expect(parseGoalEdit(text)).toBe(undefined);
  }
  expect(parseGoalRequest(addGoalDraft + "每天早上八点提醒我喝水")?.expression).toBe("08:00");
});

test("只接续前一条匹配的追问，不把其他指令当作目标名", () => {
  const draft = renameGoalDraft("每天走路");
  const question = editQuestion("rename", "每天走路");
  expect(continueGoalPrompt(draft, question, "健走")).toBe(draft + "健走");
  expect(continueGoalPrompt(draft, question, "就叫「健走」")).toBe(draft + "健走");
  const create = addGoalDraft + "散步";
  expect(continueGoalPrompt(create, parseGoalPrompt(create)!.reply, "第一步是买鞋")).toBe(subGoalDraft("散步") + "买鞋");
  expect(continueGoalPrompt(draft, "改什么名字？", "健走")).toBe(undefined);
  for (const text of ["取消", "换头像", "帮我改名字", "今天天气怎么样？", "好的", "不改了"])
    expect(continueGoalPrompt(draft, question, text)).toBe(undefined);
});

test("目标预填只有在补充了内容后才变成待保存的目标", () => {
  expect(goalDraft("其他")).toBe("我想设定一个目标，关于");
  expect(goalDraft("健康")).toBe("我想设定一个健康目标，关于");
  for (const category of ["健康", "人际关系", "金融", "职业", "兴趣", "效率提升", "其他"]) {
    const draft = goalDraft(category);
    expect(parseGoalPrompt(draft + " ")?.todo).toBe(undefined);
    expect(parseGoalPrompt(draft + " ")?.reply.endsWith("？")).toBe(true);
    expect(parseGoalPrompt(draft + " 每周跑两次。")?.todo).toMatchObject({ title: "每周跑两次", category });
  }
});

test("命名目标不保留引号，不把提醒限制当成标题，也不把问题或取消操作当成目标", () => {
  const cmd = "请创建一个名为『界面验证』的目标，不设提醒，不执行任务";
  const expected = { title: "界面验证", category: "其他", note: "已创建，不设提醒，不执行任务。" };
  expect(parseGoalPrompt(cmd)?.todo).toEqual(expected);
  expect(parseGoalPrompt(goalDraft("其他") + cmd)?.todo).toEqual(expected);
  for (const text of ["不要" + cmd, "怎么" + cmd, cmd + "吗", cmd + "？", "我想设定一个目标，关于怎么跑步？",
    "我想设定一个目标，关于不要创建", "我想设定一个目标，关于：", "我想设定一个目标，关于计划\n取消"])
    expect(parseGoalPrompt(text)?.todo).toBe(undefined);
});

test("明确的聊天定时请求转为目标及标准执行时间", () => {
  expect(parseGoalRequest("每天早上8点提醒我喝水")).toEqual({
    title: "提醒我喝水", prompt: "提醒我喝水", kind: "daily", expression: "08:00",
  });
  expect(parseGoalRequest("帮我保存一个目标，每天 09:00 汇总昨日工作。")).toMatchObject({
    kind: "daily", prompt: "汇总昨日工作", expression: "09:00",
  });
  expect(parseGoalRequest("工作日 08:30 给我发早报")).toMatchObject({ kind: "weekdays", expression: "08:30" });
  expect(parseGoalRequest("每周五17:30整理周报")).toMatchObject({ kind: "weekly", expression: "周五 17:30" });
  expect(parseGoalRequest("每月15号下午两点半提醒我对账")).toMatchObject({ kind: "monthly", expression: "15日 14:30" });
});

test("问题、否定、取消、历史描述与不明确的时间不创建目标", () => {
  for (const text of [
    "每天早上我都会喝水", "每天8点提醒我喝水吗", "每天8点提醒我喝水？", "每天8点提醒我喝水的任务",
    "不要每天8点提醒我喝水", "每天8点不要提醒我喝水", "取消每天8点提醒我喝水", "之前每天8点提醒我喝水",
    "每天早上提醒我喝水", "每天25点提醒我喝水", "每天08:68提醒我喝水", "每天8点左右提醒我喝水",
    "每天8点和9点提醒我喝水", "每天8点提醒我喝水，下午3点提醒我休息", "每月32号3点提醒我开会",
  ]) expect(parseGoalRequest(text)).toBe(undefined);
});
