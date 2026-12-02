/**
 * 知识层 B1 的测试夹具（themes.test.ts 与 themes-cli.test.ts 共用，不进产品代码）：
 * 记忆库里"取用户邮箱"那 5 条的正文（e6cc360d、0e9af364、8c0429dc、279d766e、12d9ebd1），以及读懂它们的确定性假模型。
 * 两件事——"取邮箱用哪个字段"（e6、0e、8c）和"测试库缺 mediadb、邮件 E2E 先卡在取邮箱"（8c、27、12），8c 两件事都讲。
 */
import type { ChatMessage } from "./llm.ts";
import type { PropKind } from "./l2.ts";

// ---------- 夹具：邮箱 5 条 ----------

export interface Fixture { tag: string; kind: PropKind; text: string; trigger: string; body: string }

export const MAIL = "取用户邮箱要读的字段";
export const ENV = "测试库缺 mediadb，邮件 E2E 先卡在取邮箱";

export const FIX: Record<string, Fixture> = {
  e6: {
    tag: "e6", kind: "note",
    text: "data-asset 取用户邮箱要读企微联系人表的 biz_mail 字段，不要读 email（email 基本为空）；该表没有系统用户 ID，需通过关系表关联用户",
    trigger: "当在 data-asset 里需要取用户邮箱（如把报表发到触发人邮箱）时",
    body: "备料调研在测试库实查的结论：企微表里 email 几乎全空，测试库只有 3/109 有值；biz_mail 有 86/109。这张表也没有系统用户 ID，要通过关系表关联。做邮件报表、通知这类要把内容发到用户邮箱的需求时，直接按 biz_mail 取，别在 email 上做。",
  },
  "0e": {
    tag: "0e", kind: "note",
    text: "企微成员企业邮箱取 `wework.uc_wework_user.biz_mail`，不要用 `email` 字段；该表没有 `sys_user_id`，需经 mediadb `t_sys_user_relation` 或 crm `crm_user_account_relation` 关联，缺失时用手机号兜底。",
    trigger: "当需要给企微成员发邮件、从企微侧取成员企业邮箱时",
    body: [
      "在测试库同实例只读库实查得到的口径：",
      "- `wework_test.uc_wework_user`：企业邮箱 `biz_mail` 86/109 有值，`email` 仅 3/109；`wework.uc_wework_user`：`biz_mail` 2/2、`email` 0/2。",
      "- `mediadb_test.t_sys_user` 有效用户里只有 90/419 有 `email`。",
      "- `uc_wework_user` 表内没有 `sys_user_id`，与系统用户关联要经 `mediadb.t_sys_user_relation`（`data_type=1`）或 `crm.crm_user_account_relation`（`data_type=5/6/11`），缺映射时用手机号兜底；crm 侧可参考 `WeworkAccountInfoServiceImpl`（crm-sdk）与 crm 库 `wework_account_view` 视图。",
      "- 未核实：生产 `biz_mail` 覆盖率，以及 data-asset 应用数据源在测试/生产 Nacos 对 `wework`/`mediadb`/`crm` 的跨库读权限。",
      "只查 `email` 字段会得出「大部分成员没邮箱」的错误结论，直接决定邮件报表能不能发出去。",
    ].join("\n"),
  },
  "8c": {
    tag: "8c", kind: "note",
    text: "取用户企业邮箱要取企微的 biz_mail，不是 email：email 几乎全空，biz_mail 覆盖大多数成员；系统用户与企微账号绑定不全，还要按手机号兜底。",
    trigger: "当实现或验证报表/通知的收件邮箱取数时",
    body: [
      "- 测试库实测：109 个企微成员里 email 有值仅 3 条，biz_mail 有 86 条；系统用户与企微账号有效绑定 61 条。",
      "- 企微成员表没有系统用户 ID，要经 mediadb.t_sys_user_relation 关联；取邮箱顺序：biz_mail → email → t_sys_user.email → 按手机号匹配企微成员。",
      "- 测试环境没有 mediadb 库（只有 mediadb_test），wework 成员仅 2 条且与绑定无交集；做真实 E2E 前先确认测试环境连的是哪个库，否则取邮箱会失败。",
    ].join("\n"),
  },
  "27": {
    tag: "27", kind: "note",
    text: "测试库没有 `mediadb` schema（只有 `mediadb_test`），`wework.uc_wework_user` 只有 2 条成员、与 61 条有效绑定交集为 0；真实邮件 E2E 会先卡在取邮箱，需要先确认数据源与企微同步数据。",
    trigger: "当在 data-asset 测试环境跑邮件报表真实端到端（要按用户解析企微邮箱）时",
    body: "只读探查（python + pymysql 连 `data_asset_dev`）结论。邮件任务按「系统用户 → 手机号 → 企微邮箱」解析收件人，所以第一步就取不到邮箱。主会话在 DDL 后做真实 E2E 前要先确认用哪套 schema、是否补企微成员同步，否则会把数据缺口误判成代码问题。",
  },
  "12": {
    tag: "12", kind: "pitfall",
    text: "测试库数据不支持真实邮件 E2E：先确认数据源 schema 与企微成员同步，再跑链路，否则第一步取邮箱就会失败",
    trigger: "当要在 data-asset 测试环境跑邮件报表的真实端到端（取收件人邮箱）时",
    body: "只读探查 data_asset_dev 发现：没有 `mediadb` schema（只有 `mediadb_test`）；`wework.uc_wework_user` 仅 2 条成员，和 61 条有效 t_wework_user 绑定交集为 0。而收件人邮箱解析顺序是 t_sys_user.email → biz_mail.email → 手机号匹配，缺数据时真实 E2E 必然卡在取邮箱。跑真实链路前先确认用哪套数据源（mediadb_test 还是其它）并补企微同步数据，并把结论写进汇报的「没验证的」部分。",
  },
};

/** 假模型的"读懂了"：一条记忆讲哪几件事。取邮箱字段看正文第一句（text），测试库缺 schema 看全文（text + 正文）。 */
export function matters(line: string): string[] {
  const [head] = line.split("（正文：");
  return [/biz_mail/.test(head) ? MAIL : null, /没有\s*`?mediadb`?/.test(line) ? ENV : null].filter((m): m is string => m !== null);
}

/** 向量按讲的事情摆：同一件事的条目互相接近（余弦 ≥ 0.7），不同事的正交。 */
export function matterVector(text: string): number[] {
  const ms = matters(text);
  return [ms.includes(MAIL) ? 1 : 0, ms.includes(ENV) ? 1 : 0, ms.length ? 0 : 1];
}


/** 把一题的提示词拆成：N 整段（含正文换行）、候选主题行、邻居各整段。 */
export function parseBlock(q: string): { n: string; candidates: { ref: string; title: string }[]; neighbors: { ref: string; line: string }[] } {
  let n = "";
  const candidates: { ref: string; title: string }[] = [];
  const neighbors: { ref: string; line: string }[] = [];
  let into: "n" | "m" | "other" = "other";
  for (const l of q.split("\n").slice(1)) {
    const cand = /^(t\d+) 「(.+?)」/.exec(l);
    if (l.startsWith("N: ")) { n = l; into = "n"; }
    else if (l.startsWith("候选主题") || l.startsWith("邻居")) into = "other";
    else if (cand) { candidates.push({ ref: cand[1], title: cand[2] }); into = "other"; }
    else if (/^m\d+: /.test(l)) { neighbors.push({ ref: l.split(":")[0], line: l }); into = "m"; }
    else if (into === "n") n += `\n${l}`;
    else if (into === "m") neighbors[neighbors.length - 1].line += `\n${l}`;
  }
  return { n, candidates, neighbors };
}


export interface ThemeQuestion {
  n: string;
  candidates: { ref: string; title: string }[];
  neighbors: { ref: string; line: string }[];
}

/**
 * 假模型的回答：按系统提示词的第一句分辨关系判定还是主题归属判定，回答都由 matters 确定。
 * themeReply 给了就不按"读懂了"回答主题题。
 */
export function modelReply(msgs: ChatMessage[], themeReply?: (q: ThemeQuestion) => unknown): { isTheme: boolean; results: unknown[] } {
  const isTheme = msgs[0].content!.includes("主题归属判定器");
  const qs = msgs[1].content!.split("## ").slice(1);
  if (!isTheme) {
    return {
      isTheme,
      results: qs.map((q, i) => {
        const b = parseBlock(q);
        const mine = matters(b.n);
        const rels = b.neighbors.flatMap((x) => (matters(x.line).some((m) => mine.includes(m)) ? [{ relation: "refines", target: x.ref, reason: "同一件事" }] : []));
        return { id: `q${i + 1}`, relations: rels.length ? rels : [{ relation: "unrelated", target: null, reason: "无关" }] };
      }),
    };
  }
  return {
    isTheme,
    results: qs.map((q, i) => {
      const b = parseBlock(q);
      if (themeReply) return { id: `q${i + 1}`, ...(themeReply(b) as object) };
      const mine = matters(b.n);
      const themes = b.candidates.filter((c) => mine.includes(c.title)).map((c) => c.ref);
      const fresh = mine.filter((m) => !b.candidates.some((c) => c.title === m));
      const new_themes = fresh.flatMap((m) => {
        const withs = b.neighbors.filter((x) => matters(x.line).includes(m)).map((x) => x.ref);
        return withs.length ? [{ title: m, with: withs }] : [];
      });
      return { id: `q${i + 1}`, themes, new_themes, reason: "假模型" };
    }),
  };
}

/** 主题归属判定的提示词（B1 起排空循环里关系判定之后多这一步）。 */
export const isThemePrompt = (msgs: ChatMessage[]): boolean => msgs[0].content!.includes("主题归属判定器");

/** 只关心关系判定的老测试用：每道主题题都答"孤立"，不开主题。 */
export function isolatedThemeReply(msgs: ChatMessage[]): { results: unknown[] } {
  const count = msgs[1].content!.split("## ").length - 1;
  return { results: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, themes: [], new_themes: [], reason: "假模型" })) };
}
