/*
平安好车主「天天油大礼」满100减50 自动抢 · Quantumult X 版 v2.4
场次：每周二/周五/周六 10:00（活动规则以活动页为准）

v2.4 相对 v2.3 的改动（依据 2026-12-18 日志与 12-19 诊断结果）：
1. 登录过期识别：接口实测返回 HTTP 480 + {"info":"账号登录过期，请重新登录","status":7}，
   v2.3 只认 401/403 和 msg 字段，认不出来，会空打到次数用完。
   现在 HTTP 480/401、status=7、info/msg 含"登录过期/重新登录/未登录"都判为登录失效，立即停火并通知。
2. 成功判定不再只看 msg：接口正常返回的 msg 就是「操作成功」，真正结果在 data 里。
   code=0 时停火（同一场通常只能参与一次），并把 data 原文放进通知，请自己去「我的卡券」确认；
   不再用 msg 关键字断言"抢到了"。
3. 限流退避：遇到 HTTP 429/5xx 暂停 1.5 秒再发，429 累计 3 次直接停，避免被风控。
4. 通知带统计：各 HTTP/code 出现次数、最后一条返回原文、捕获距今小时数，不用翻日志。
5. 开抢前自检（probe）：离下一场超过 10 分钟运行时，不再直接退出，而是只发 1 个请求，
   通知「登录有效 / 已过期」。建议加一个 09:30 的定时任务，提前知道要不要重抓。

安装（圈X）：
- 重写订阅：https://33225174.github.io/seven-homepage/pingan/pingan_grab.conf
- 定时任务 task_local（两条）：
  30 9 * * 2,5,6 https://33225174.github.io/seven-homepage/pingan/pingan_grab.js, tag=平安加油券自检, enabled=true
  59 9 * * 2,5,6 https://33225174.github.io/seven-homepage/pingan/pingan_grab.js, tag=平安加油券抢券, enabled=true
- 首次/登录过期：开重写+MITM，进小程序手动点一次抢券，收到「已捕获」通知后关重写即可。
  登录态大约一天内就会过期，建议每场开抢前（09:30 之前）重新捕获一次。

注意：自动化抢券可能违反活动规则，风控有权取消资格；凭据只存本机，别导出分享。
*/

const $ = new Env("平安加油券抢券");
const KEY = "pingan_grab_req";        // 完整请求（含凭据，只存本机）
const META_KEY = "pingan_grab_meta";  // 元信息（无凭据）
const LAST_KEY = "pingan_grab_last";  // 上次收到成功响应的时间戳，防同场重跑
const LOCK_KEY = "pingan_grab_lock";  // 单实例锁 {round, id, at}
const DAYS = [2, 5, 6];               // 周二/周五/周六
const LEAD = 120;                     // 提前 10:00 多少毫秒发第一发
const WINDOW_MS = 30000;              // 开抢后持续打多久
const MAX_SHOTS = 60;                 // 单场最多发多少次
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOGIN_RE = /登录过期|重新登录|未登录|登录失效/;

if (typeof $request !== "undefined") {
  // ---------- 抓取模式 ----------
  try {
    const url = $request.url || "";
    if (url.includes("/grab/v1/draw")) {
      const keep = {};
      for (const [k, v] of Object.entries($request.headers || {})) {
        if (/^(cookie|content-type|user-agent|referer|origin|accept|accept-language|secret_token|platcode|platenv|platenvsub|platversion|isshowloading)$/i.test(k)) keep[k] = v;
      }
      const saved = {
        url,
        method: $request.method || "POST",
        headers: keep,
        body: $request.body || "",
        capturedAt: new Date().toISOString(),
      };
      $.setdata(JSON.stringify(saved), KEY);
      $.setdata(JSON.stringify({
        capturedAt: saved.capturedAt,
        host: "icore-hczhd.pingan.com.cn",
        hasBody: !!saved.body,
      }), META_KEY);
      $.msg("平安加油券", "已捕获抢券请求 ✅", "可以关掉重写/MITM 了；定时任务会自检并抢券");
      $.log(`[抓取] 已保存 ${saved.capturedAt}`);
    }
  } catch (e) {
    $.log(`[抓取] 失败 ${e}`);
  }
  $.done({});
} else {
  // ---------- 抢券 / 自检模式 ----------
  (async () => {
    const raw = $.getdata(KEY);
    if (!raw) {
      $.msg("平安加油券", "还没捕获到抢券请求 ❌", "开重写进平安好车主小程序，手动点一次抢券");
      return $.done();
    }
    const cfg = JSON.parse(raw);

    const capAgeH = (Date.now() - new Date(cfg.capturedAt).getTime()) / 3600e3;
    const ageTxt = `捕获于 ${capAgeH.toFixed(1)} 小时前`;

    const headers = { ...cfg.headers };
    for (const k of Object.keys(headers)) {
      if (/^(content-length|host|accept-encoding|connection|content-encoding)$/i.test(k)) delete headers[k];
    }

    // 解析响应：返回 {j, text, code, msg}。msg 同时兼容 msg / message / info 三种字段
    const parse = (resp) => {
      const text = (resp && resp.body) || "";
      let j = null;
      try { j = JSON.parse(text); } catch {}
      const code = j && j.code !== undefined ? String(j.code) : "";
      const msg = (j && (j.msg || j.message || j.info || j.description)) || text.slice(0, 60);
      return { j, text, code, msg };
    };
    const isLoginExpired = (status, p) =>
      status === 480 || status === 401 ||
      (p.j && String(p.j.status) === "7") ||
      LOGIN_RE.test(p.msg || "") || LOGIN_RE.test(p.text || "");

    // 同场防重跑
    const last = Number($.getdata(LAST_KEY) || 0);
    if (Date.now() - last < 10 * 60e3) {
      $.log("[抢券] 10 分钟内已收到成功响应，跳过");
      return $.done();
    }

    // 确定本场开抢时刻
    const now0 = Date.now();
    const todayStart = (() => {
      const t = new Date(now0);
      t.setHours(10, 0, 0, 0);
      return DAYS.includes(t.getDay()) ? t.getTime() : null;
    })();
    let start = nextStartTs();
    if (todayStart && now0 >= todayStart && now0 <= todayStart + 2 * 60e3) {
      start = todayStart; // 本场已开抢，立刻补抢
    } else if (todayStart && now0 > todayStart + 2 * 60e3) {
      // 本场已开抢超过 2 分钟：这时手动运行若走自检，会真发一个抽奖请求，
      // 可能白白消耗本场参与资格，所以一个请求都不发，直接通知。
      $.msg("平安加油券", "本场已过", `今天 10:00 这场已结束，未发任何请求。${ageTxt}`);
      return $.done();
    } else if (!start || start - now0 > 10 * 60e3) {
      // ---- 自检模式：只发 1 个请求，检查登录是否有效 ----
      try {
        const resp = await $.post({ url: cfg.url, headers, body: cfg.body, timeout: 8000 });
        const p = parse(resp);
        $.log(`[自检] HTTP ${resp.status} ${p.text.slice(0, 200)}`);
        if (isLoginExpired(resp.status, p)) {
          $.msg("平安加油券", "登录已过期 ❌", `请开重写进小程序手动点一次抢券重新捕获。${ageTxt}`);
        } else if (p.code === "3000") {
          $.msg("平安加油券", "登录有效 ✅", `活动暂未开始（正常）。${ageTxt}`);
        } else {
          $.msg("平安加油券", `自检返回 HTTP ${resp.status} code=${p.code}`, `${p.text.slice(0, 200)}\n${ageTxt}`);
        }
      } catch (e) {
        $.msg("平安加油券", "自检请求失败", String(e));
      }
      return $.done();
    }

    // 单实例锁：同一场只允许一份实例
    const myId = `${now0}-${Math.random().toString(36).slice(2, 8)}`;
    let lastBeat = 0;
    const beat = (force) => {
      if (force || Date.now() - lastBeat > 15000) {
        lastBeat = Date.now();
        $.setdata(JSON.stringify({ round: start, id: myId, at: lastBeat }), LOCK_KEY);
      }
    };
    try {
      const lock = JSON.parse($.getdata(LOCK_KEY) || "null");
      if (lock && lock.round === start && Date.now() - lock.at < 45000) {
        $.log("[抢券] 同一场已有实例在跑，本份退出");
        return $.done();
      }
    } catch {}
    beat(true);
    await sleep(300 + Math.random() * 500);
    try {
      const lock2 = JSON.parse($.getdata(LOCK_KEY) || "null");
      if (lock2 && lock2.round === start && lock2.id !== myId) {
        $.log("[抢券] 单实例锁被另一份接管，本份退出");
        return $.done();
      }
    } catch {}

    // 对齐整点：等到开抢前 LEAD 毫秒，等待期间保持心跳
    if (start - Date.now() > 1000) {
      $.log(`[抢券] 等待开抢，目标 ${new Date(start).toLocaleTimeString("zh-CN", { hour12: false })}`);
      await waitUntil(start - LEAD, beat);
    }

    let stopped = false;
    let result = null;
    let lastSeen = "";
    let pauseUntil = 0;
    let rate429 = 0;
    const tally = {}; // 各「HTTP/code」出现次数

    const fire = async (i) => {
      if (stopped) return;
      try {
        const resp = await $.post({ url: cfg.url, headers, body: cfg.body, timeout: 8000 });
        const p = parse(resp);
        const key = `${resp.status}/${p.code || (p.j && p.j.status) || "-"}`;
        tally[key] = (tally[key] || 0) + 1;
        $.log(`[抢券] 第${i + 1}发 HTTP ${resp.status} code=${p.code} ${p.msg} | ${p.text.slice(0, 160)}`);
        lastSeen = `最后返回 HTTP ${resp.status} ${p.text.slice(0, 120)}`;

        if (stopped) return;
        if (isLoginExpired(resp.status, p)) {
          result = "登录已过期 ❌ 开重写进小程序手动点一次重新捕获";
          stopped = true;
        } else if (resp.status === 403) {
          result = "被拒绝（HTTP 403），可能被风控拦截";
          stopped = true;
        } else if (resp.status === 429) {
          rate429++;
          pauseUntil = Date.now() + 1500;
          if (rate429 >= 3) {
            result = "被限流（HTTP 429 累计 3 次），已停止";
            stopped = true;
          }
        } else if (resp.status >= 500) {
          pauseUntil = Date.now() + 1500;
        } else if (p.code === "0") {
          // 正常接口的 msg 就是「操作成功」，真实结果在 data 里，这里只如实转述
          const data = p.j && p.j.data !== undefined ? JSON.stringify(p.j.data).slice(0, 160) : "";
          result = `收到成功响应(code=0)：${p.msg} ${data}\n请去「我的卡券」确认是否中券`;
          $.setdata(String(Date.now()), LAST_KEY);
          stopped = true;
        } else if (p.code === "3202" || /已领完|已抢完|重复领取|已参与/.test(p.msg)) {
          result = result || `没抢到或已参与：${p.msg}`;
          stopped = true;
        }
        // code=3000 活动暂未开始 / 其它：继续发
      } catch (e) {
        tally["err"] = (tally["err"] || 0) + 1;
        $.log(`[抢券] 第${i + 1}发失败 ${e}`);
      }
    };

    // 前 8 发密发，之后每约 500ms 一发，直到开抢后 WINDOW_MS；迟到补抢至少给 WINDOW_MS 窗口
    const jobs = [];
    let i = 0;
    const deadline = Math.max(start + WINDOW_MS, Date.now() + WINDOW_MS);
    while (!stopped && Date.now() < deadline && i < MAX_SHOTS) {
      beat();
      if (pauseUntil > Date.now()) await sleep(pauseUntil - Date.now());
      if (stopped) break;
      jobs.push(fire(i)); i++;
      await sleep(i <= 8 ? 200 * (0.7 + Math.random() * 0.6) : 500 * (0.8 + Math.random() * 0.4));
    }
    await Promise.all(jobs);

    const stat = Object.entries(tally).map(([k, v]) => `${k}×${v}`).join(" ");
    const body = [stat && `统计 ${stat}`, lastSeen, ageTxt].filter(Boolean).join("\n");
    $.msg("平安加油券", result || `${i} 发打完，未确认抢到`, body);
    $.done();
  })().catch((e) => {
    $.msg("平安加油券", "脚本出错", String(e));
    $.done();
  });
}

function nextStartTs() {
  const now = Date.now();
  for (let i = 0; i < 8; i++) {
    const t = new Date(now);
    t.setHours(0, 0, 0, 0);
    t.setDate(t.getDate() + i);
    t.setHours(10, 0, 0, 0);
    if (DAYS.includes(t.getDay()) && t.getTime() > now) return t.getTime();
  }
  return null;
}

async function waitUntil(target, beat) {
  for (;;) {
    if (beat) beat();
    const d = target - Date.now();
    if (d <= 0) return;
    await sleep(Math.min(d > 1500 ? d - 500 : Math.max(d / 2, 5), 10000));
  }
}

// ---------- Env（chavyleung Env.js 精简版，兼容圈X/Surge/Loon） ----------
function Env(name) {
  const isQuanX = typeof $task !== "undefined";
  const isSurge = typeof $httpClient !== "undefined" && typeof $loon === "undefined";
  const isLoon = typeof $loon !== "undefined";
  return {
    name,
    log: (...a) => console.log(`[${name}] ` + a.join(" ")),
    msg: (title, subtitle, body) => {
      if (isQuanX) $notify(title, subtitle, body);
      else if (isSurge || isLoon) $notification.post(title, subtitle, body);
      console.log(`[通知] ${title} ${subtitle} ${body}`);
    },
    getdata: (key) => {
      if (isQuanX) return $prefs.valueForKey(key);
      if (isSurge || isLoon) return $persistentStore.read(key);
      return null;
    },
    setdata: (val, key) => {
      if (isQuanX) return $prefs.setValueForKey(val, key);
      if (isSurge || isLoon) return $persistentStore.write(val, key);
      return false;
    },
    post: (opts) =>
      new Promise((resolve, reject) => {
        if (isQuanX) {
          $task.fetch({ method: "POST", ...opts }).then(
            (r) => resolve({ status: r.statusCode, body: r.body }),
            (e) => reject(e)
          );
        } else if (isSurge || isLoon) {
          $httpClient.post(opts, (err, resp, body) => {
            if (err) reject(err);
            else resolve({ status: resp.status, body });
          });
        } else {
          reject(new Error("不支持的环境"));
        }
      }),
    done: (val = {}) => {
      if (typeof $done !== "undefined") $done(val);
    },
  };
}
