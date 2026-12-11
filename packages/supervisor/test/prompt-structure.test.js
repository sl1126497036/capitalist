/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");

const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");
const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");
const {GroundingPromptService} = require("../dist/service/worker/prompts/GroundingPromptService.js");
const CN = ["一", "二", "三", "四", "五", "六", "七", "八"];
const DISPATCH = {
  id: "D-test1",
  stage: "S1",
  shard: "",
  action: "把列表的偶数行加一层很淡的隔行底色，其它样式不动。",
  at: "2026-11-06T00:00:00.000Z",
  atts: [],
};
const ARGS = {root: "/tmp/demo", target: "演示", id: "W-test", dispatch: DISPATCH};

/** 仅识别顶层区块：形如 `【三、边界】` 的带中文序号标题。子块标题没有序号，不计入。 */
function blocks(text) {
  return text
    .split("\n")
    .filter((l) => /^【[一二三四五六七八]、/.test(l))
    .map((l) => /^【[一二三四五六七八]、(.+?)】/.exec(l)[1]);
}

/** 顶层区块的序号序列（用于断言连续）。 */
function seq(text) {
  return text
    .split("\n")
    .map((l) => /^【([一二三四五六七八])、/.exec(l)?.[1])
    .filter(Boolean);
}

test("首次派单：七块，序号连续不重复", () => {
  const text = FirstPromptService.of().buildPrompt(ARGS);
  const s = seq(text);
  assert.equal(s.length, 7, `实际区块：${blocks(text).join(" / ")}`);
  assert.deepEqual(s, CN.slice(0, 7), "序号必须从“一”连续排到“七”，不能跳号或重复");
});

test("续跑：与首次派单同一套块序", () => {
  const fresh = FirstPromptService.of().buildPrompt(ARGS);
  const resume = ResumePromptService.of().buildResumePrompt(ARGS);
  assert.deepEqual(blocks(resume), blocks(fresh), "两个入口的块序必须一致，否则同一派单在两条路径上阅读顺序不同");
});

test("修复单：七块；诊断单（只读）少一块核对现状，序号仍连续", () => {
  const fix = FirstPromptService.of().buildPrompt({...ARGS, dispatch: {...DISPATCH, role: "fix"}});
  const diag = FirstPromptService.of().buildPrompt({...ARGS, dispatch: {...DISPATCH, role: "diagnose"}});

  assert.equal(seq(fix).length, 7, `修复单区块：${blocks(fix).join(" / ")}`);
  assert.deepEqual(seq(fix), CN.slice(0, 7));

  assert.equal(seq(diag).length, 6, `诊断单区块：${blocks(diag).join(" / ")}`);
  assert.deepEqual(seq(diag), CN.slice(0, 6), "诊断单没有“核对现状”，后面的序号要整体前移");
  assert.ok(!blocks(diag).some((n) => n.includes("核对现状")), "只读派单不应包含动手前核对这一段");
});

test("不再有重复的核对现状：只有一块，且合并了两边独有的内容", () => {
  const text = FirstPromptService.of().buildPrompt(ARGS);
  const headings = text.split("\n").filter((l) => /^【/.test(l) && l.includes("核对现状"));
  assert.equal(headings.length, 1, `“核对现状”只应有一个区块标题，实际：${headings.join(" / ")}`);
  assert.ok(text.includes("文件的修改时间晚于本派单创建时刻"), "核对现状中的修改时间判据要保留");
  assert.ok(text.includes("与已验收的做法相反"), "preflight 独有的核对项要保留");
  assert.ok(text.includes("读本派单作用对象的当前状态"), "核对现状中的作用对象判据要保留");
});

test("边界段含“不跑全量”约束与申报例外，两个入口都在", () => {
  for (const text of [FirstPromptService.of().buildPrompt(ARGS), ResumePromptService.of().buildResumePrompt(ARGS)]) {
    assert.ok(text.includes("不跑全量测试、不做整体构建"), "缺“不跑全量测试、不做整体构建”");
    assert.ok(text.includes("先申报范围与预计耗时，经许可后再跑"), "缺全量的申报例外");
  }
});

test("“带超时”只写一遍：结束规则里说完，不再在动作清单里重复", () => {
  const text = FirstPromptService.of().buildPrompt(ARGS);
  const hits = text.split("\n").filter((l) => l.includes("带超时与无输出判定"));
  assert.equal(hits.length, 1, `实际出现 ${hits.length} 处：\n${hits.join("\n")}`);
});

test("旧标题不再出现（已被合并或重命名）", () => {
  const text = FirstPromptService.of().buildPrompt(ARGS);
  for (const gone of ["【只认这一单】", "【动手前先对齐现状】", "【碰到问题就申报", "做这几件事："]) {
    assert.ok(!text.includes(gone), `“${gone}”已被合并，不应仍存在`);
  }
});

test("核对现状块可以指定标题：修复派单传入对应序号", () => {
  assert.equal(GroundingPromptService.of().buildGroundingBlock(DISPATCH, "【三、动手前先核对现状】")[0], "【三、动手前先核对现状】");
  assert.equal(GroundingPromptService.of().buildGroundingBlock(DISPATCH)[0], "【二、动手前先核对现状】", "默认值供业务派单使用");
});

test("派单抬头不写阶段号：工作进程只执行这条派单", () => {
  const text = FirstPromptService.of().buildPrompt(ARGS);
  assert.ok(text.includes("派单 D-test1"), "抬头要保留派单编号");
  /*
   * 抬头曾写“派单 4-1（阶段 S0，标题 …）”。工作进程会将其复述回申报
   * （“S0 盘点：…”），而工作进程只拿到自己这条派单，写阶段号既无执行含义，
   * 还会暗示还有其他阶段未提供。
   */
  const leaked = text.split("\n").filter((l) => /阶段\s*S\d/.test(l));
  assert.deepStrictEqual(leaked, [], `提示词中不应出现阶段号：${leaked.join(" / ")}`);

  const resume = ResumePromptService.of().buildResumePrompt(ARGS);
  assert.ok(resume.includes("派单 D-test1"), "续跑的抬头同样保留派单编号");
  assert.deepStrictEqual(
    resume.split("\n").filter((l) => /阶段\s*S\d/.test(l)),
    [],
    "续跑提示词中也不应出现阶段号",
  );
});
