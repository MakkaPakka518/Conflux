/**
 * 资源聚合 — Conflux 版
 * 分类片库 + 搜索 + 详情 + 播放：长掌资源站（api.changzhang.tv）
 * 的分类、搜索、详情和 HLS 播放线路。画质从 HLS 主清单的
 * #EXT-X-STREAM-INF RESOLUTION 识别（4K/2K/1080P/720P/480P），
 * 未知画质不编造。TMDB 聚合可选，需要包设置的 TMDB API Key；
 * 不填时自有 vod 链接不受影响。代理来自片库实例 params 或包设置。
 */

var API = "https://api.changzhang.tv/api.php/provide/vod/";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
var TMDB_API_BASE = "https://api.themoviedb.org/3/";
var IMAGE_HEADERS = {"User-Agent": UA, Referer: "https://changzhang.tv/"};
var MEDIA_HEADERS = {"User-Agent": UA};
var DETAIL_TTL = 5 * 60 * 1000, DETAIL_MAX = 30;
// 内存缓存只是进程内加速：调用可能在新运行环境执行，不能依赖它，
// 正确性只靠重新请求；Conflux 层缓存由各扩展的 cache.ttlSeconds 负责。
var detailCache = new Map();
var matchCache = new Map();

function clean(value) {
  return String(value == null ? "" : value).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
function positive(value) { return /^[1-9]\d*$/.test(String(value || "")); }
function http(value) { return /^https?:\/\/[a-z\d.-]+(?::\d+)?(?:[/?#][^\s\\]*)?$/i.test(String(value || "")); }
function prefix(value) {
  var p = clean(value).replace(/\/+$/, "");
  if (!p && !clean(value)) return "";
  if (!/^https?:\/\/[a-z\d.-]+(?::\d+)?(?:\/[\w.~-]+)*$/i.test(p) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(p)) {
    throw new ExtensionError({code: "invalid_params", message: "[资源聚合] 请填写有效的前置代理根地址，不要包含查询参数"});
  }
  return p + "/";
}
// 代理解析顺序：来源实例 params.proxy → 包设置 settings.proxy → 直连。
function proxyOf(ctx, input) {
  var fromParams = input && input.params && input.params.proxy;
  if (fromParams != null && clean(fromParams)) return prefix(fromParams);
  var fromSettings = ctx && ctx.settings && ctx.settings.proxy;
  if (fromSettings != null && clean(fromSettings)) return prefix(fromSettings);
  return "";
}
function proxyRequired(ctx, input, required) {
  var p = proxyOf(ctx, input);
  if (required && !p) throw new ExtensionError({code: "invalid_params", message: "[资源聚合] 该条目使用前置代理，请先在片库实例或包设置里填代理"});
  return p;
}
function unavailable(message) {
  return new ExtensionError({code: "unavailable", message: message, retryable: true});
}
function via(p, url) {
  if (!http(url)) throw unavailable("[资源聚合] 无效的资源地址");
  return !p || url.indexOf(p) === 0 ? url : p + url;
}
function image(value, p) {
  var url = clean(value);
  if (!url) return "";
  if (url.indexOf("//") === 0) url = "https:" + url;
  return http(url) ? via(p, url) : "";
}
function pageOf(input) {
  var page = input && input.page && input.page.page;
  var n = Number(page);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}
function yearOf(value) {
  var text = clean(value);
  if (!text) return "";
  if (!/^(?:19|20)\d{2}(?:-(?:19|20)\d{2})?$/.test(text)) throw new ExtensionError({code: "invalid_params", message: "[资源聚合] 年份请填 2026 或 2020-2026"});
  var parts = text.split("-"), start = parts[0], end = parts[1] || start;
  if (Number(start) > Number(end)) throw new ExtensionError({code: "invalid_params", message: "[资源聚合] 年份起始不能晚于结束"});
  return text;
}
function owned(raw) {
  var match = /^vod:(detail|play):([1-9]\d*)(?::([1-9]\d*))?(?::(via))?$/.exec(String(raw || ""));
  if (!match) return null;
  return {kind: match[1], id: match[2], episode: match[3] ? Number(match[3]) : 0, via: !!match[4]};
}
function endpoint(fields) {
  return API + "?" + Object.keys(fields).filter(function (key) { return fields[key] !== "" && fields[key] != null; })
    .map(function (key) { return encodeURIComponent(key) + "=" + encodeURIComponent(String(fields[key])); }).join("&");
}
function parseBody(data) {
  if (typeof data === "string") {
    try { return JSON.parse(data); } catch (e) { throw unavailable("[资源聚合] 采集接口未返回 JSON"); }
  }
  return data;
}
async function api(ctx, fields, p) {
  var response;
  try {
    response = await ctx.http.get(via(p, endpoint(fields)), {headers: {"User-Agent": UA, Referer: "https://changzhang.tv/"}});
  } catch (error) {
    throw unavailable("[资源聚合] 采集接口请求失败：" + (clean(error && error.message) || "网络错误"));
  }
  if (p && http(response && response.url) && String(response.url).indexOf(p) !== 0) {
    throw unavailable("[资源聚合] 采集接口请求离开了前置代理");
  }
  var status = Number(response && (response.status != null ? response.status : 200));
  if (status < 200 || status >= 300) throw unavailable("[资源聚合] 采集接口返回 HTTP " + status);
  var data = parseBody(response && response.data);
  if (!data || Number(data.code) !== 1 || !Array.isArray(data.list)) throw unavailable("[资源聚合] 采集接口返回了无效数据");
  return data;
}
async function getText(ctx, p, url, referer) {
  var response;
  try {
    response = await ctx.http.get(via(p, url), {headers: {"User-Agent": UA, Referer: referer || "https://changzhang.tv/"}});
  } catch (error) {
    throw unavailable("[资源聚合] 请求失败：" + (clean(error && error.message) || "网络错误"));
  }
  if (p && http(response && response.url) && String(response.url).indexOf(p) !== 0) {
    throw unavailable("[资源聚合] 请求离开了前置代理");
  }
  var status = Number(response && (response.status != null ? response.status : 200));
  if (status < 200 || status >= 300) throw unavailable("[资源聚合] 上游返回 HTTP " + status);
  if (typeof (response && response.data) !== "string") throw unavailable("[资源聚合] 上游未返回文本");
  return response.data;
}
function episodeNumber(label, index) {
  var match = /(?:第\s*)?(\d+)\s*(?:集|话|話|回)/.exec(String(label || "")) || /^(\d+)$/.exec(String(label || ""));
  return match ? Number(match[1]) : index;
}
function mediaTypeOf(vod, episodes) {
  var parent = Number(vod.type_id_1 || Math.floor(Number(vod.type_id || 0) / 100));
  if (parent === 1) return "movie";
  if (episodes && episodes.length === 1 && !/集|话|話|回|期/.test(episodes[0].label || "")) return "movie";
  if (!episodes && parent === 4 && !/集|话|話|回|期/.test(clean(vod.vod_remarks))) return "movie";
  return "tv";
}
function listItemOf(vod, episodes, p) {
  var id = String(vod.vod_id || "");
  if (!positive(id)) return null;
  var link = "vod:detail:" + id + (p ? ":via" : "");
  var mediaType = mediaTypeOf(vod, episodes);
  var score = Number(vod.vod_score), rating = Number.isFinite(score) && score > 0 ? score : undefined;
  var poster = image(vod.vod_pic, p);
  var item = {
    ref: {source: "url", id: link, mediaType: mediaType},
    title: clean(vod.vod_name) || ("资源影片 " + id),
    description: clean(vod.vod_content || vod.vod_blurb),
    overview: clean(vod.vod_content || vod.vod_blurb),
    genre: clean(vod.type_name),
    releaseDate: clean(vod.vod_pubdate || vod.vod_year)
  };
  if (rating != null) item.rating = rating;
  if (!item.description) { delete item.description; delete item.overview; }
  if (!item.genre) delete item.genre;
  if (!item.releaseDate) delete item.releaseDate;
  if (poster) item.images = {poster: poster};
  return item;
}
function parseGroups(vod) {
  var names = String(vod.vod_play_from || "").split("$$$");
  var blocks = String(vod.vod_play_url || "").split("$$$");
  var groups = [];
  for (var index = 0; index < blocks.length; index++) {
    var entries = [];
    for (var raw_i = 0; raw_i < blocks[index].split("#").length; raw_i++) {
      var raw = blocks[index].split("#")[raw_i];
      var text = String(raw || "").trim();
      if (!text) continue;
      var cut = text.indexOf("$");
      var label = clean(cut >= 0 ? text.slice(0, cut) : "正片") || ("第" + (entries.length + 1) + "集");
      var url = clean(cut >= 0 ? text.slice(cut + 1) : text);
      if (!http(url)) continue;
      entries.push({label: label, url: url, episode: episodeNumber(label, entries.length + 1)});
    }
    if (!entries.length) continue;
    groups.push({name: clean(names[index]) || ("线路" + (groups.length + 1)), entries: entries});
  }
  return groups;
}
function buildEpisodes(groups) {
  if (!groups.length) return [];
  var base = groups[0];
  for (var gi = 0; gi < groups.length; gi++) if (groups[gi].entries.length > base.entries.length) base = groups[gi];
  return base.entries.map(function (entry, index) {
    var sources = [];
    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      var positional = group.entries[index];
      var candidate = positional && positional.label === entry.label ? positional :
        (group.entries.length === base.entries.length ? positional : group.entries.find(function (item) { return item.label === entry.label; }));
      if (candidate) sources.push({name: group.name, url: candidate.url});
    }
    return {label: entry.label, episode: entry.episode, sources: sources};
  }).filter(function (episode) { return episode.sources.length; });
}
async function fetchSeries(ctx, id, p) {
  var data = await api(ctx, {ac: "videolist", ids: String(id)}, p);
  var vod = data.list.find(function (item) { return String(item.vod_id) === String(id); });
  if (!vod) throw unavailable("[资源聚合] 没有找到影片 " + id);
  var episodes = buildEpisodes(parseGroups(vod));
  return {vod: vod, episodes: episodes};
}
async function series(ctx, id, p) {
  var now = Date.now(), cacheKey = id + (p ? ":via" : ""), hit = detailCache.get(cacheKey);
  if (hit && hit.promise && now - hit.at < DETAIL_TTL) return await hit.promise;
  if (detailCache.size >= DETAIL_MAX) detailCache.delete(detailCache.keys().next().value);
  var entry = {at: now, promise: fetchSeries(ctx, id, p)};
  detailCache.set(cacheKey, entry);
  try { return await entry.promise; }
  catch (error) { detailCache.delete(cacheKey); throw error; }
}
// 播放页 share 链接统一映射为 /play/<id>/<ep>/index.m3u8。
// 分享/播放地址的域名会换（svip.czzyplay.com、svip11.czzyplay.com……），
// 只认 czzyplay.com 自家子域名，主机原样保留，不写死。
function shareToPlay(url) {
  var text = String(url || "");
  var m = /^https:\/\/((?:[A-Za-z0-9-]+\.)*czzyplay\.com)\/(?:share|play)\/([1-9]\d*)\/([A-Za-z0-9_-]{1,64})(?:\/index\.m3u8)?\/?(?:[?#][^\s\\]*)?$/.exec(text);
  return m ? "https://" + m[1] + "/play/" + m[2] + "/" + m[3] + "/index.m3u8" : "";
}

/* ---------------------------------------------- TMDB 跨包聚合匹配
   站点没有 TMDB ID。Conflux 的 App 会把 TMDB 详情页的 ref（tmdb id /
   type / season / episode）直接交给 playback 的 sources；这里反向用
   TMDB 元数据在采集站检索同名条目，校验类型/年份/季，再按集解析。
   电影按年份（±1）严格校验；剧集要求季号与站内「第N季」一致且年份
   （±1）一致，找不到对应季则放弃，避免串集串片；每关键词最多翻到
   第 2 页。没有 TMDB Key 时这条路走不通，返回 null / []，不抛错。 */
function normTitle(value) { return String(value == null ? "" : value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ""); }
function stripQuality(value) {
  return String(value == null ? "" : value)
    .replace(/普通话版?|国语版?|粤语版?|日语版?|英语版?|中配版?|原声版?|台配版?|港配版?/g, "")
    .replace(/未删减版?|修复版?|重映版?|完整版|导演剪辑版|加更版|会员版|抢先版|高清版?|超清版?|蓝光版?|tc版?/gi, "")
    .replace(/\b(?:hd|bluray|blu-ray|web-?dl|hdtv|4k|2160p|1080p|720p)\b/gi, "");
}
function baseTitle(value) {
  return normTitle(stripQuality(value).replace(/第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇]/g, ""));
}
function cnNumber(text) {
  var digits = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9};
  if (text === "十") return 10;
  if (text.length === 1) return digits[text] || 0;
  if (text[0] === "十") return 10 + (digits[text[1]] || 0);
  if (text[1] === "十") return (digits[text[0]] || 0) * 10 + (digits[text[2]] || 0);
  return 0;
}
function seasonOf(value) {
  var match = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部期]/.exec(String(value || ""));
  if (!match) return 1;
  return /^\d+$/.test(match[1]) ? Number(match[1]) : (cnNumber(match[1]) || 1);
}
function mediaKindOf(vod) {
  var parent = Number(vod.type_id_1 || Math.floor(Number(vod.type_id || 0) / 100));
  return parent === 1 ? "movie" : "tv";
}
function episodeCount(vod) {
  var max = 0;
  for (var bi = 0; bi < String(vod.vod_play_url || "").split("$$$").length; bi++) {
    var block = String(vod.vod_play_url || "").split("$$$")[bi];
    var count = block.split("#").filter(function (item) { return String(item).trim(); }).length;
    if (count > max) max = count;
  }
  return max;
}
function titleScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.indexOf(b) !== -1 || b.indexOf(a) !== -1) return 0.6 + 0.35 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  var grams = function (text) { var out = {}; for (var i = 0; i < text.length - 1; i++) out[text.slice(i, i + 2)] = true; if (text.length === 1) out[text] = true; return out; };
  var ga = grams(a), gb = grams(b), shared = 0, sizeA = 0, sizeB = 0;
  Object.keys(ga).forEach(function (g) { sizeA++; if (gb[g]) shared++; });
  Object.keys(gb).forEach(function () { sizeB++; });
  return sizeA && sizeB ? shared / (sizeA + sizeB - shared) : 0;
}
function tmdbApiKey(ctx) {
  return ctx && ctx.settings && ctx.settings.tmdbApiKey ? String(ctx.settings.tmdbApiKey).trim() : "";
}
async function tmdbGet(ctx, path, query) {
  var apiKey = tmdbApiKey(ctx);
  if (!apiKey) return null;
  var q = Object.assign({}, query || {}, {api_key: apiKey, language: "zh-CN"});
  var res;
  try {
    res = await ctx.http.get(TMDB_API_BASE + path, {query: q});
  } catch (error) {
    return null;
  }
  var status = Number(res && (res.status != null ? res.status : 200));
  if (status < 200 || status >= 300) return null;
  var body = res && res.data;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { return null; } }
  return body;
}
async function tmdbMeta(ctx, tmdbId, type) {
  var res = await tmdbGet(ctx, type + "/" + tmdbId, {});
  if (!res) return null;
  var title = clean(type === "movie" ? (res.title || res.original_title) : (res.name || res.original_name));
  var original = clean(type === "movie" ? res.original_title : res.original_name);
  var date = String((type === "movie" ? res.release_date : res.first_air_date) || "");
  if (!title && !original) return null;
  return {title: title, original: original, year: Number(date.slice(0, 4)) || 0};
}
async function matchVodByTmdb(ctx, params, p) {
  var tmdbId = positive(params.tmdbId) ? String(params.tmdbId) :
    (positive(params.id) && ["movie", "tv"].indexOf(params.type) !== -1 ? String(params.id) : "");
  if (!tmdbId) return null;
  var type = params.type === "movie" ? "movie" : "tv";
  // season 为 0 表示调用方没给季号（如详情页）：跳过季号校验，只看片名/年份。
  var season = type === "tv" ? (positive(params.season) ? Number(params.season) : 0) : 0;
  var cacheKey = type + "." + tmdbId + ".s" + season + (p ? ":via" : "");
  if (matchCache.has(cacheKey)) return matchCache.get(cacheKey) || null;
  var meta;
  try { meta = await tmdbMeta(ctx, tmdbId, type); } catch (error) { matchCache.set(cacheKey, false); return null; }
  if (!meta) { matchCache.set(cacheKey, false); return null; }
  var targetBase = baseTitle(meta.title || meta.original);
  var queries = [clean(params.seriesName), meta.title, meta.original].filter(function (value, index, all) { return value && all.indexOf(value) === index; });
  var best = null, bestScore = 0;
  for (var qi = 0; qi < queries.length; qi++) {
    var query = queries[qi];
    for (var pg = 1; pg <= 2; pg++) {
      var data;
      try { data = await api(ctx, {ac: "videolist", wd: query, pg: pg, pagesize: 20}, p); } catch (error) { break; }
      if (!data.list.length) break;
      for (var vi = 0; vi < data.list.length; vi++) {
        var vod = data.list[vi];
        var score = titleScore(targetBase, baseTitle(vod.vod_name));
        if (score < 0.72) continue;
        var year = Number(String(vod.vod_year || "").slice(0, 4));
        if (type === "tv") {
          if (season && seasonOf(vod.vod_name) !== season) continue;
          if (meta.year && year && Math.abs(year - meta.year) > 1) continue;
        } else {
          if (mediaKindOf(vod) !== "movie" && episodeCount(vod) !== 1) continue;
          if (meta.year && year && Math.abs(year - meta.year) > 1) continue;
        }
        if (score > bestScore) { bestScore = score; best = vod; }
      }
      if (best && bestScore >= 0.9) break;
    }
    if (best && bestScore >= 0.999) break;
  }
  if (matchCache.size >= DETAIL_MAX) matchCache.delete(matchCache.keys().next().value);
  matchCache.set(cacheKey, best || false);
  return best;
}
function selectEpisode(episodes, params) {
  if (!episodes.length) return null;
  var want = positive(params.episode) ? Number(params.episode) : 0;
  if (!want) return episodes[0];
  return episodes.find(function (episode) { return episode.episode === want; }) || episodes[want - 1] || null;
}
function streamsOf(episode, p) {
  var candidates = [], seen = {};
  for (var si = 0; si < episode.sources.length; si++) {
    var source = episode.sources[si];
    var play = shareToPlay(source.url);
    if (!play || seen[play]) continue;
    seen[play] = true;
    candidates.push({name: source.name, url: play});
  }
  return candidates;
}
// ---- 画质识别 ----
// 采集站本身不给画质字段：实测 vod_play_from 只是 "changzhang$$$changzhangm3u8"，
// 播放地址的标签只是语言（国语/TC中字/英语），vod_remarks 只有 "HD中字"/"TC中字"。
// 所以 name/description 里从来没有 4K/1080P 这类词，App 只能归到"其他"。
// 能显示 4K/1080P 的模块，是因为它们把画质写进了 name/description，
// 最可靠的来源是 HLS 主清单里的 #EXT-X-STREAM-INF RESOLUTION=WxH。
function qualityLabelForHeight(height) {
  var h = Number(height) || 0;
  if (h >= 2160) return "4K";
  if (h >= 1440) return "2K";
  if (h >= 1080) return "1080P";
  if (h >= 720) return "720P";
  if (h >= 480) return "480P";
  if (h >= 360) return "360P";
  return "";
}
function qualityFromPlaylist(text) {
  var bestH = 0, bestBw = 0;
  var re = /RESOLUTION=(\d+)x(\d+)/g, m;
  while ((m = re.exec(String(text || "")))) {
    var h = Number(m[2]);
    var bwM = /BANDWIDTH=(\d+)/.exec(String(text || "").slice(Math.max(0, m.index - 200), m.index));
    var bw = bwM ? Number(bwM[1]) : 0;
    if (h > bestH || (h === bestH && bw > bestBw)) { bestH = h; bestBw = bw; }
  }
  return qualityLabelForHeight(bestH);
}
function qualityFromText(text) {
  var t = String(text || "").toLowerCase();
  if (/(2160p|3840x2160|4k|uhd)/.test(t)) return "4K";
  if (/(1440p|2560x1440|2k)/.test(t)) return "2K";
  if (/(1080p|1920x1080)/.test(t)) return "1080P";
  if (/(720p|1280x720)/.test(t)) return "720P";
  if (/(480p|854x480)/.test(t)) return "480P";
  if (/蓝光|超清/.test(t)) return "1080P";
  if (/高清|\bhd\b|hd中字/.test(t)) return "1080P";
  return "";
}
// 分片地址里的码率目录是本站唯一的画质档位：实测 3000k 分片是
// 1920x800（1080P 档）。清单本身没有 RESOLUTION 时，用它兜底。
// 3000k=1080P 是实测的，其余档位按常见 HLS 码率阶梯推断。
function qualityFromSegmentBitrate(text) {
  var m = /\/(\d+)k\/[^\s"']*\.ts/i.exec(String(text || ""));
  if (!m) return "";
  var kbps = Number(m[1]);
  if (kbps >= 4500) return "4K";
  if (kbps >= 2500) return "1080P";
  if (kbps >= 1200) return "720P";
  if (kbps >= 700) return "480P";
  if (kbps > 0) return "360P";
  return "";
}
// 地址里的画质只认带 p 的写法（如 /720p/、_1080p.m3u8），
// 裸数字（vod id、token 里都可能出现 720/1280）不算，否则会误标。
function qualityFromUrl(url) {
  var m = /(?:^|[^0-9a-z])(2160p|1440p|1080p|720p|480p|360p|4k|2k)(?:[^0-9a-z]|$)/i.exec(String(url || "").toLowerCase());
  if (!m) return "";
  var q = m[1].toLowerCase();
  if (q === "4k") return "4K";
  if (q === "2k") return "2K";
  return q.toUpperCase();
}
function checkMasterPlaylist(text) {
  if (!/^\s*#EXTM3U\b/.test(text)) throw unavailable("[资源聚合] 播放地址未返回 HLS 清单");
  var master = false, end = false;
  var lines = text.split(/\r?\n/);
  for (var li = 0; li < lines.length; li++) {
    var line = lines[li].trim();
    if (!line) continue;
    if (/^#EXT-X-STREAM-INF:/.test(line)) master = true;
    if (line === "#EXT-X-ENDLIST") end = true;
    if (line.indexOf("#EXT-X-") === 0) {
      var tag = line.split(":")[0].slice(7);
      if (!/^(?:VERSION|INDEPENDENT-SEGMENTS|START|STREAM-INF|MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|SESSION-KEY|KEY|MAP|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|DISCONTINUITY|ENDLIST|PLAYLIST-TYPE|I-FRAMES-ONLY|PROGRAM-DATE-TIME|GAP|BITRATE|BYTERANGE)$/.test(tag)) {
        throw unavailable("[资源聚合] 不支持该 HLS 标签：" + tag);
      }
    } else if (/^#EXT/i.test(line) && !/^#(?:EXTM3U$|EXTINF:)/.test(line)) {
      throw unavailable("[资源聚合] 不支持该 HLS 扩展");
    }
  }
  if (!master && !end) throw unavailable("[资源聚合] 仅支持可预检的点播清单");
}
function childURL(base, ref) {
  if (!ref || /[\s\\{}]/.test(ref)) throw unavailable("[资源聚合] 不支持动态或非法 HLS 引用");
  if (http(ref)) return ref;
  if (ref.indexOf("//") === 0) return base.split(":")[0] + ":" + ref;
  if (/^[\w+.-]+:/.test(ref)) throw unavailable("[资源聚合] 不支持该 HLS URI");
  var origin = base.match(/^https?:\/\/[^/]+/i)[0], path = ref.split(/[?#]/)[0];
  if (!path) return base.split(/[?#]/)[0] + ref;
  var parts = path.charAt(0) === "/" ? [""] : base.slice(origin.length).split(/[?#]/)[0].split("/").slice(0, -1);
  var segs = (path.charAt(0) === "/" ? path.slice(1) : path).split("/");
  for (var si = 0; si < segs.length; si++) {
    var part = segs[si], dot = part.replace(/%2e/ig, ".");
    if (dot === ".") continue;
    if (dot === "..") { if (parts.length > 1) parts.pop(); } else parts.push(part);
  }
  return origin + parts.join("/") + ref.slice(path.length);
}
async function checkHLS(ctx, proxy, entry, seen, preText) {
  if (!seen) seen = new Set();
  if (seen.has(entry)) return;
  if (seen.size >= 32) throw unavailable("[资源聚合] HLS 子清单过多");
  seen.add(entry);
  var text = preText != null ? preText : await getText(ctx, proxy, entry);
  if (!/^\s*#EXTM3U\b/.test(text)) throw unavailable("[资源聚合] 前置代理未返回 HLS 清单");
  var nextList = false, master = false, end = false;
  var children = new Set();
  function check(ref, list) {
    var resolved = childURL(entry, ref);
    if (resolved.indexOf(proxy) !== 0 || !http(resolved.slice(proxy.length))) {
      throw unavailable("[资源聚合] HLS 含未中转的地址：请启用代理的播放列表重写");
    }
    if (list) children.add(resolved);
  }
  var lines = text.split(/\r?\n/);
  for (var li = 0; li < lines.length; li++) {
    var line = lines[li].trim();
    if (!line) continue;
    if (line.charAt(0) !== "#") {
      check(line, nextList || /\.m3u8(?:[?#]|$)/i.test(line));
      nextList = false;
      continue;
    }
    if (/^#EXT-X-STREAM-INF:/.test(line)) { master = true; nextList = true; }
    if (line === "#EXT-X-ENDLIST") end = true;
    if (line.indexOf("#EXT-X-") === 0) {
      var tag = line.split(":")[0].slice(7);
      if (!/^(?:VERSION|INDEPENDENT-SEGMENTS|START|STREAM-INF|MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|SESSION-KEY|KEY|MAP|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|DISCONTINUITY|ENDLIST|PLAYLIST-TYPE|I-FRAMES-ONLY|PROGRAM-DATE-TIME|GAP|BITRATE|BYTERANGE)$/.test(tag)) {
        throw unavailable("[资源聚合] 代理模式不接受未验证的 HLS 标签：" + tag);
      }
      var uris = /(?:[:,])\s*URI\s*=\s*"([^"]+)"/gi, match;
      while ((match = uris.exec(line))) check(match[1], /^(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF)$/.test(tag));
    } else if (/^#EXT/i.test(line) && !/^#(?:EXTM3U$|EXTINF:)/.test(line)) {
      throw unavailable("[资源聚合] 不支持该 HLS 扩展");
    }
  }
  if (!master && !end) throw unavailable("[资源聚合] 代理模式下仅支持可预检的点播清单");
  var it = children.values();
  var next = it.next();
  while (!next.done) { await checkHLS(ctx, proxy, next.value, seen); next = it.next(); }
}
async function buildStreams(ctx, candidates, episode, p, hint) {
  var results = [];
  for (var i = 0; i < candidates.length; i += 3) {
    var batch = await Promise.all(candidates.slice(i, i + 3).map(async function (source) {
      try {
        var url = via(p, source.url);
        var text = await getText(ctx, p, url);
        if (!/^\s*#EXTM3U\b/.test(text)) return null;
        if (p) await checkHLS(ctx, p, url, new Set(), text);
        else checkMasterPlaylist(text);
        var quality = qualityFromPlaylist(text) ||
          qualityFromSegmentBitrate(text) ||
          qualityFromText(source.name + " " + episode.label + " " + (hint || "")) ||
          qualityFromUrl(source.url);
        var line = source.name ? " · " + source.name : "";
        var id = (quality ? quality + "-" : "play-") + String(source.name || "line").replace(/[^A-Za-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "") || "play";
        return {
          id: id,
          name: quality ? quality + line : "播放资源" + line,
          description: episode.label + (quality ? " · " + quality : " · HLS"),
          url: url, headers: MEDIA_HEADERS, player: "app"
        };
      } catch (error) {
        return {error: clean(error && error.message) || "[资源聚合] 播放线路解析失败"};
      }
    }));
    results.push.apply(results, batch);
  }
  var streams = results.filter(function (item) { return item && item.url; });
  if (!streams.length) {
    var failure = results.find(function (item) { return item && item.error; });
    if (failure) throw unavailable(failure.error);
  }
  return streams;
}

// ---- 扩展入口 ----
async function loadCatalog(ctx, input) {
  var params = (input && input.params) || {};
  var p = proxyOf(ctx, input);
  var category = positive(params.genreId) ? String(params.genreId) : clean(params.category || "all");
  var data = await api(ctx, {ac: "videolist", t: category === "all" ? "" : category, year: yearOf(params.year),
    isend: ["0", "1"].indexOf(String(params.isend)) !== -1 ? String(params.isend) : "", pg: pageOf(input), pagesize: 20}, p);
  var items = data.list.map(function (vod) { return listItemOf(vod, null, p); }).filter(Boolean);
  var result = {items: items};
  // 采集站每页 20 条：满页就给下一页 token，不满就是末页。
  if (items.length >= 20) result.next = {type: "page", page: pageOf(input) + 1};
  return result;
}
async function searchCon(ctx, input) {
  var keyword = clean(input && input.query);
  if (!keyword) return {items: []};
  var p = proxyOf(ctx, input);
  var data = await api(ctx, {ac: "videolist", wd: keyword, pg: pageOf(input), pagesize: 20}, p);
  var items = data.list.map(function (vod) { return listItemOf(vod, null, p); }).filter(Boolean);
  var result = {items: items};
  if (items.length >= 20) result.next = {type: "page", page: pageOf(input) + 1};
  return result;
}
async function loadDetailCon(ctx, input) {
  var ref = (input && input.ref) || {};
  var p = proxyOf(ctx, input);
  var vod = null, season = 1;
  if (ref.source === "url") {
    var key = owned(ref.id);
    if (!key || key.kind !== "detail") return null;
    p = proxyRequired(ctx, input, key.via);
    var result;
    try { result = await series(ctx, key.id, p); } catch (error) { return null; }
    vod = result.vod;
    season = seasonOf(vod.vod_name) || 1;
    var item = listItemOf(vod, result.episodes, p);
    if (!item) return null;
    item.images = item.images || {};
    if (item.images.poster) item.images.detailPoster = item.images.poster;
    var genreList = String(vod.type_name || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (genreList.length) item.genres = genreList.map(function (t) { return {id: t, title: t}; });
    item.episodes = result.episodes.map(function (episode) {
      return {season: season, episode: episode.episode, title: episode.label, ref: ref};
    });
    return item;
  }
  if (ref.source === "tmdb") {
    if (!tmdbApiKey(ctx)) return null;
    var matched = await matchVodByTmdb(ctx, {tmdbId: ref.id, type: ref.mediaType || "tv", season: 0}, p);
    if (!matched) return null;
    vod = matched;
    season = seasonOf(vod.vod_name) || 1;
    var episodes = buildEpisodes(parseGroups(vod));
    var tmdbItem = listItemOf(vod, episodes, p);
    if (!tmdbItem) return null;
    tmdbItem.ref = ref;
    tmdbItem.images = tmdbItem.images || {};
    if (tmdbItem.images.poster) tmdbItem.images.detailPoster = tmdbItem.images.poster;
    var g2 = String(vod.type_name || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (g2.length) tmdbItem.genres = g2.map(function (t) { return {id: t, title: t}; });
    tmdbItem.episodes = episodes.map(function (episode) {
      return {season: season, episode: episode.episode, title: episode.label, ref: ref};
    });
    return tmdbItem;
  }
  return null;
}
async function loadPlayback(ctx, input) {
  var ref = (input && input.ref) || {};
  var p = proxyOf(ctx, input);
  try {
    if (ref.source === "url") {
      var key = owned(ref.id);
      if (!key || !key.id) return [];
      p = proxyRequired(ctx, input, key.via);
      var result = await series(ctx, key.id, p);
      var index;
      if (key.kind === "play" && key.episode) index = key.episode - 1;
      else if (positive(input.episode)) index = Number(input.episode) - 1;
      else index = 0;
      var episode = result.episodes[index];
      if (!episode) return [];
      var candidates = streamsOf(episode, p);
      if (!candidates.length) return [];
      return await buildStreams(ctx, candidates, episode, p, result.vod.vod_remarks);
    }
    if (ref.source === "tmdb") {
      if (!tmdbApiKey(ctx)) { console.log("[资源聚合] TMDB 未配置 API Key，无法按 TMDB 匹配资源"); return []; }
      var params = {tmdbId: ref.id, type: ref.mediaType || "tv", season: input.season, episode: input.episode};
      var vod = await matchVodByTmdb(ctx, params, p);
      if (!vod) { console.log("[资源聚合] TMDB 未匹配到资源", {tmdbId: params.tmdbId, type: params.type, season: params.season, episode: params.episode}); return []; }
      var ep = selectEpisode(buildEpisodes(parseGroups(vod)), params);
      if (!ep) return [];
      var cands = streamsOf(ep, p);
      if (!cands.length) return [];
      return await buildStreams(ctx, cands, ep, p, vod.vod_remarks);
    }
    return [];
  } catch (error) {
    if (error && error.code === "unavailable") throw error;
    throw unavailable(clean(error && error.message) || "[资源聚合] 播放线路解析失败");
  }
}

var CATEGORIES = [
  {value: "all", title: "全部"},
  {value: "1", title: "电影片"}, {value: "101", title: "电影片 · 动作片"}, {value: "102", title: "电影片 · 喜剧片"},
  {value: "103", title: "电影片 · 科幻片"}, {value: "104", title: "电影片 · 恐怖片"}, {value: "105", title: "电影片 · 爱情片"},
  {value: "106", title: "电影片 · 剧情片"}, {value: "107", title: "电影片 · 战争片"}, {value: "6", title: "电影片 · 纪录片"},
  {value: "108", title: "电影片 · 动画片"}, {value: "109", title: "电影片 · 伦理片"},
  {value: "2", title: "连续剧"}, {value: "201", title: "连续剧 · 国产剧"}, {value: "202", title: "连续剧 · 欧美剧"},
  {value: "203", title: "连续剧 · 香港剧"}, {value: "204", title: "连续剧 · 韩国剧"}, {value: "205", title: "连续剧 · 台湾剧"},
  {value: "206", title: "连续剧 · 日本剧"}, {value: "207", title: "连续剧 · 海外剧"}, {value: "208", title: "连续剧 · 泰国剧"},
  {value: "4", title: "动漫片"}, {value: "401", title: "动漫片 · 国产动漫"}, {value: "402", title: "动漫片 · 日韩动漫"},
  {value: "403", title: "动漫片 · 欧美动漫"}, {value: "404", title: "动漫片 · 港台动漫"}, {value: "405", title: "动漫片 · 海外动漫"},
  {value: "3", title: "综艺片"}, {value: "301", title: "综艺片 · 大陆综艺"}, {value: "302", title: "综艺片 · 港台综艺"},
  {value: "303", title: "综艺片 · 日韩综艺"}, {value: "304", title: "综艺片 · 欧美综艺"},
  {value: "8", title: "体育"}, {value: "801", title: "体育 · 足球"}, {value: "802", title: "体育 · 篮球"},
  {value: "5", title: "短剧"}, {value: "501", title: "短剧 · 都市脑洞"}, {value: "502", title: "短剧 · 古装仙侠"},
  {value: "503", title: "短剧 · 反转爽文"}, {value: "504", title: "短剧 · 重生民国"}, {value: "505", title: "短剧 · 穿越年代"},
  {value: "506", title: "短剧 · 现代言情"}, {value: "507", title: "短剧 · 闪婚离婚"}, {value: "508", title: "短剧 · 女恋总裁"}
];

definePackage({
  id: "czzyplay.makka_con",
  title: "资源聚合",
  version: "1.0.6",
  engine: 1,
  permissions: {
    network: [
      "https://api.changzhang.tv",
      "https://svip.czzyplay.com",
      "https://api.themoviedb.org",
      "https://changzhang.tv"
    ]
  },
  settings: [
    {
      name: "tmdbApiKey",
      title: "TMDB API Key（可选）",
      type: "text",
      default: "",
      description: "可选。只在 App 或用户直接用 TMDB id 调本包的 detail / playback 时用；主路径（标题搜索匹配）不需要 Key，不填也不影响播放。"
    },
    {
      name: "proxy",
      title: "前置代理根地址（可选）",
      type: "text",
      default: "",
      description: "填写后所有请求使用「代理根地址/完整目标网址」，不回退直连。代理须中转重定向、支持 Range，并重写 HLS 清单。注意：代理域名不在 permissions.network 里时 App 可能拒绝请求。"
    }
  ],
  extensions: [
    {
      type: "widget", id: "catalog", title: "资源片库",
      template: "poster-grid", cache: {ttlSeconds: 600},
      params: [
        {name: "category", title: "分类", type: "select", default: "all", options: CATEGORIES},
        {name: "year", title: "年份", type: "text", default: "", description: "留空全部；可填 2026 或 2020-2026"},
        {name: "isend", title: "完结状态", type: "select", default: "all", options: [
          {value: "all", title: "全部"}, {value: "1", title: "已完结"}, {value: "0", title: "连载中"}
        ]},
        {name: "proxy", title: "前置代理根地址（可选）", type: "text", default: "", description: "留空用包设置的代理；填了以这里为准。"}
      ],
      load: loadCatalog
    },
    {
      type: "search", id: "main", title: "搜索资源",
      search: searchCon
    },
    {
      type: "detail", id: "main", title: "资源聚合详情",
      accepts: {sources: ["url", "tmdb"], mediaTypes: ["movie", "tv"]},
      cache: {ttlSeconds: 300},
      load: loadDetailCon
    },
    {
      type: "playback", id: "main", title: "播放资源线路",
      accepts: {sources: ["url"], mediaTypes: ["movie", "tv"]},
      sources: loadPlayback
    }
  ]
});
