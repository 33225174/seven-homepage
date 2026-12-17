/*
节点一键检测 · Quantumult X event-interaction 脚本 v1.2
长按任意节点 → 选「节点检测」，脚本自动拿到该节点，测：
  入口（域名/IP/归属/ASN）、出口（IP/归属/机房还是家宽）、
  TCP 与 HTTP 延迟、抖动、小文件下载速度，最后给线路等级推断。

[task_local] 加一行：
event-interaction https://33225174.github.io/seven-homepage/qx/node_check.js, tag=节点检测, img-url=text.magnifyingglass.system, enabled=true

隐私：get_server_description 返回的配置里带密码，本脚本只取主机名和协议，
密码不显示、不记录、不发给任何接口。对外只查询入口/出口 IP 的公开归属。
局限：圈X脚本发不了 ICMP，做不了 traceroute，所以等级是「入口位置+ASN+延迟」
的推断，不是路由实锤。国内入口分不清 IPLC 专线还是国内中转，会如实标注。
*/

const tag = (typeof $environment !== "undefined" && $environment.params) || "";

function fetchJSON(url, policy) {
  const req = { url, headers: { "User-Agent": "Mozilla/5.0" } };
  if (policy) req.opts = { policy };
  return $task.fetch(req).then(r => { try { return JSON.parse(r.body); } catch (e) { return null; } }, () => null);
}
function timed(url, policy) {
  const t0 = Date.now();
  const req = { url, headers: { "User-Agent": "Mozilla/5.0" } };
  if (policy) req.opts = { policy };
  return $task.fetch(req).then(r => ({ ms: Date.now() - t0, len: (r.body || "").length, ok: true }),
                                () => ({ ms: Date.now() - t0, len: 0, ok: false }));
}
const IP_FIELDS = "fields=status,country,countryCode,regionName,city,isp,org,as,hosting,proxy,mobile,query&lang=zh-CN";
function ipInfo(ip, policy) { return fetchJSON("http://ip-api.com/json/" + (ip || "") + "?" + IP_FIELDS, policy); }

function asnOf(info) {
  const m = info && info.as && info.as.match(/^AS(\d+)/);
  return m ? m[1] : "";
}
// 入口 ASN → 线路含义（只写有把握的）
const ASN_NOTE = {
  "58807": "移动 CMIN2 精品网", "4809": "电信 CN2 精品网", "9929": "联通 9929 精品网",
  "10099": "联通国际 CUG", "58453": "移动国际 CMI（普通）", "4134": "电信 163 骨干（普通）",
  "4837": "联通骨干（普通）", "9808": "移动国内骨干", "4812": "电信国内",
  "4760": "香港 HKT", "9304": "香港 Hutchison", "2914": "NTT", "2497": "日本 IIJ",
  "17676": "SoftBank", "4773": "SoftBank", "2516": "KDDI", "13335": "Cloudflare",
  "16509": "Amazon AWS", "15169": "Google", "8075": "Microsoft Azure", "45102": "阿里云",
  "132203": "腾讯云", "45090": "腾讯云", "136907": "华为云"
};
const PREMIUM = ["58807", "4809", "9929"];
const PLAIN_CN = ["58453", "4134", "4837", "10099"];
// 出口运营商关键词 → 家宽倾向
const RESI = ["softbank", "ntt", "kddi", "au one", "hkt", "hong kong broadband", "hinet", "chunghwa",
  "korea telecom", "kt ", "sk broadband", "verizon", "comcast", "at&t", "t-mobile", "spectrum",
  "bt ", "british telecom", "orange", "bell", "telus", "singtel", "starhub", "nuro", "so-net"];

function classify(entry, exit, tcpMs) {
  const reasons = [];
  let grade = "?", name = "判不准";
  const entryCN = entry && entry.countryCode === "CN";
  const exitCN = exit && exit.countryCode === "CN";
  const a = asnOf(entry);
  if (entryCN && exit && !exitCN) {
    grade = "S/B"; name = "国内入口 · 专线或国内中转";
    reasons.push("入口在国内、出口在国外，跨境段不走你的国际出口");
    reasons.push("IPLC/IEPL 专线和国内中转在脚本层面长得一样，晚高峰不掉速才算真专线");
  } else if (entry && !entryCN) {
    if (PREMIUM.includes(a)) {
      grade = "A"; name = "精品直连（" + ASN_NOTE[a] + "）";
      reasons.push("入口直接挂在精品网上");
    } else if (PLAIN_CN.includes(a)) {
      grade = "D"; name = "普通直连（" + (ASN_NOTE[a] || "运营商普通国际出口") + "）";
      reasons.push("入口在运营商普通国际网上，晚高峰大概率堵");
    } else {
      grade = "C/D"; name = "境外直连 / 境外中转";
      reasons.push("入口在境外且不是三大运营商精品网，回程有没有优化脚本看不见");
      reasons.push("晚高峰测一次：速度不腰斩、抖动小，说明回程做了优化");
    }
  }
  if (tcpMs != null && tcpMs >= 0) {
    if (tcpMs <= 30) reasons.push("TCP 握手 " + tcpMs + "ms，入口离你很近");
    else if (tcpMs >= 150) reasons.push("TCP 握手 " + tcpMs + "ms，入口物理距离远或绕路");
  }
  return { grade, name, reasons };
}

function exitType(exit) {
  if (!exit) return "未知";
  const s = ((exit.isp || "") + " " + (exit.org || "") + " " + (exit.as || "")).toLowerCase();
  const HOSTING_KNOWN = ["akari","squirrel","cloudflare","amazon","aws","google","microsoft","azure","alibaba","tencent","huawei","digitalocean","vultr","linode","ovh","hetzner","m247","datacamp","cogent","he.net","hurricane","leaseweb","choopa","psychz","cmi","china mobile international","chinatelecom","ctexcel","quadranet","hostwinds","globalcloud","pq hosting","pq.hosting","aeza","vds","hosting","data center","datacenter","server","cloud"];
  if (HOSTING_KNOWN.some(k => s.includes(k))) return "机房 IP（已知托管商，数据库可能没标）";
  const resi = RESI.some(k => s.includes(k));
  if (resi && !exit.hosting) return "家宽倾向 ✅";
  if (resi && exit.hosting) return "运营商 IP，但数据库标机房（多半广播/商宽）";
  if (exit.hosting) return "机房 IP";
  return "数据库未标机房（不等于家宽，看运营商名字）";
}

function esc(s) { return String(s == null ? "—" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
function row(k, v) {
  return '<div style="padding:7px 0;border-bottom:1px solid rgba(128,128,128,.18)">' +
    '<div style="opacity:.5;font-size:12px;margin-bottom:1px">' + k + '</div>' +
    '<div style="word-break:break-all;line-height:1.35">' + v + "</div></div>";
}

async function main() {
  if (!tag) {
    $done({ title: "节点检测", message: "这个脚本要长按节点触发。\n在节点列表里长按任意节点，选「节点检测」。" });
    return;
  }
  // 1) 节点配置 → 只取协议和主机名
  let proto = "", host = "", port = "";
  try {
    const r = await $configuration.sendMessage({ action: "get_server_description", content: tag });
    const desc = r && r.ret && r.ret[tag];
    if (desc) {
      const first = desc.split(",")[0].trim();
      const eq = first.indexOf("=");
      if (eq > 0) {
        proto = first.slice(0, eq).trim();
        const hp = first.slice(eq + 1).trim();
        const m6 = hp.match(/^\[(.+)\]:(\d+)$/);
        if (m6) { host = m6[1]; port = m6[2]; }
        else { const i = hp.lastIndexOf(":"); host = i > 0 ? hp.slice(0, i) : hp; port = i > 0 ? hp.slice(i + 1) : ""; }
      }
    }
  } catch (e) {}

  // 2) 并行：解析入口、圈X延迟基准、出口 IP
  const isIP = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  const resolveP = !host ? Promise.resolve(null)
    : isIP ? Promise.resolve(host)
    : fetchJSON("https://dns.alidns.com/resolve?name=" + encodeURIComponent(host) + "&type=A", "direct")
        .then(d => {
          const ans = d && d.Answer && d.Answer.filter(x => x.type === 1);
          return ans && ans.length ? ans[0].data : null;
        });
  const benchP = $configuration.sendMessage({ action: "url_latency_benchmark", content: [tag] })
    .then(r => (r && r.ret && r.ret[tag]) || null, () => null);
  const exitP = ipInfo("", tag);
  const [entryIP, bench, exit] = await Promise.all([resolveP, benchP, exitP]);
  const entry = entryIP ? await ipInfo(entryIP, "direct") : null;

  // 3) 抖动：4 次完整握手；再测 3MB 下载
  const jitters = [];
  for (let i = 0; i < 4; i++) {
    const r = await timed("http://www.gstatic.com/generate_204", tag);
    if (r.ok) jitters.push(r.ms);
  }
  const speed = await timed("https://speed.cloudflare.com/__down?bytes=3000000", tag);
  const mbps = speed.ok && speed.len > 100000 ? (speed.len * 8 / (speed.ms / 1000) / 1e6) : null;

  const tcpMs = bench ? bench[0] : null, httpMs = bench ? bench[1] : null;
  const c = classify(entry && entry.status === "success" ? entry : null,
                     exit && exit.status === "success" ? exit : null, tcpMs);
  const now = new Date();
  const peak = now.getHours() >= 20 && now.getHours() <= 23;

  let h = '<div style="font-family:-apple-system,sans-serif;font-size:15px;line-height:1.5;padding:2px 2px 6px">';
  h += '<div style="text-align:center;padding:6px 0 10px"><div style="font-size:34px;font-weight:800">' + esc(c.grade) + ' 档</div>' +
       '<div style="font-weight:600">' + esc(c.name) + "</div>" +
       '<div style="opacity:.55;font-size:13px">' + esc(tag) + (peak ? " · 晚高峰实测" : " · 非高峰，晚 21 点再测才算数") + "</div></div>";
  h += row("协议", esc(proto || "未知") + (port ? " · 端口 " + esc(port) : ""));
  h += row("入口", esc(host || "读不到") + (entryIP && entryIP !== host ? "<br>" + esc(entryIP) : ""));
  if (entry && entry.status === "success") {
    h += row("入口归属", esc(entry.country + " " + entry.regionName + " " + entry.city));
    h += row("入口网络", esc(entry.as) + (ASN_NOTE[asnOf(entry)] ? "<br><b>" + esc(ASN_NOTE[asnOf(entry)]) + "</b>" : ""));
  }
  if (exit && exit.status === "success") {
    h += row("出口 IP", esc(exit.query));
    h += row("出口归属", esc(exit.country + " " + exit.regionName + " " + exit.city));
    h += row("出口网络", esc(exit.as));
    h += row("IP 类型", "<b>" + esc(exitType(exit)) + "</b>");
  } else {
    h += row("出口", "连不通，节点可能挂了");
  }
  h += row("延迟", "TCP " + (tcpMs != null && tcpMs >= 0 ? tcpMs + "ms" : "—") +
                   " · HTTP " + (httpMs != null && httpMs >= 0 ? httpMs + "ms" : "—"));
  if (jitters.length) {
    const mn = Math.min(...jitters), mx = Math.max(...jitters);
    h += row("抖动", jitters.join(" / ") + " ms（差 " + (mx - mn) + "ms）");
  }
  h += row("下载", mbps ? mbps.toFixed(1) + " Mbps（3MB 小文件，只看量级）" : "测速失败或太慢");
  h += '<div style="margin-top:10px;font-size:13px;opacity:.75">' +
       c.reasons.map(r => "· " + esc(r)).join("<br>") +
       "<br>· 脚本做不了 traceroute，等级是推断不是路由实锤</div></div>";
  $done({ title: "节点检测", htmlMessage: h });
}

main().catch(e => $done({ title: "节点检测", message: "出错了：" + e }));
