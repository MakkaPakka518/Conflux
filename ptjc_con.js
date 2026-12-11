/**
 * 玛卡巴卡云端剧场 — Conflux 版
 * 骨朵、豆瓣、精选剧场、热门番剧、芒果TV、流媒体 TOP 10、
 * 爱优腾芒哔看点与动画疯人气榜。
 * 8 个 widget（每个榜单一个）+ 1 个 detail；榜单本身不带搜索、
 * 不提供播放线路，播放由其他包（如资源聚合包）的 playback
 * 按 tmdb ref 解析。
 */

var DATA_BASE = "https://raw.githubusercontent.com/MakkaPakka518/List/refs/heads/main/data/";
var TMDB_API_BASE = "https://api.themoviedb.org/3/";
var TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/";

// TMDB 图片 CDN 是公开地址，不需要 API Key。官方 sample 也是直接拼完整 URL。
function tmdbImage(path, size) {
  if (!path) return undefined;
  var p = String(path);
  if (/^https?:\/\//.test(p)) return p;
  return TMDB_IMAGE_BASE + size + (p.charAt(0) === "/" ? p : "/" + p);
}

function tmdbPoster(path) { return tmdbImage(path, "w500"); }
function tmdbBackdrop(path) { return tmdbImage(path, "w780"); }

// 标题按 App 语言显示：中文环境优先用数据里自带的中文名
// （tmdbTitle，如 FlixPatrol 条目的“梦魇绝镇”）；没有中文名就用原名；
// 非中文环境用原名。只用数据里已有的字段，不靠 TMDB Key，不多发请求。
function hasCJK(value) { return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(String(value || "")); }
function isChineseLocale(locale) {
  var l = String(locale || "").toLowerCase().replace(/_/g, "-");
  return l === "zh" || l.indexOf("zh-") === 0;
}
function pickTitle(raw, locale) {
  var zh = isChineseLocale(locale);
  var ordered = zh
    ? [raw.tmdbTitle, raw.title, raw.sourceTitle, raw.displayTitle]
    : [raw.title, raw.sourceTitle, raw.displayTitle, raw.tmdbTitle];
  if (zh) {
    for (var i = 0; i < ordered.length; i++) {
      if (hasCJK(ordered[i])) return ordered[i];
    }
  }
  for (var j = 0; j < ordered.length; j++) {
    if (ordered[j]) return ordered[j];
  }
  return "";
}

function cleanStr(value) {
  return String(value == null ? "" : value).trim();
}

function toNumber(value, fallback) {
  var n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Conflux 的 ExtensionError 在 runtime 里是全局的；本地 node --check 不需要它。
// 上游不可用时抛它，App 会显示错误；空结果返回 {items: []}，不要抛错。
function unavailable(message) {
  return new ExtensionError({ code: "unavailable", message: message, retryable: true });
}

async function fetchJson(ctx, filename, cacheTtlSeconds) {
  var url = DATA_BASE + filename;
  var res;
  try {
    res = await ctx.http.get(url, cacheTtlSeconds ? { cacheTtlSeconds: cacheTtlSeconds } : undefined);
  } catch (e) {
    throw unavailable("榜单加载失败，请检查网络连线");
  }
  var status = res && res.status != null ? Number(res.status) : 200;
  if (status < 200 || status >= 300) throw unavailable("榜单加载失败：上游返回 HTTP " + status);
  var data = res && res.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch (e) { throw unavailable("榜单数据不是合法 JSON：" + filename); }
  }
  return data;
}

// 完全纯本地的同步排序逻辑，速度极快。
function sortList(list, sortType) {
  if (!list || !Array.isArray(list) || list.length === 0) return list || [];
  if (!sortType || sortType === "default") return list;
  return list.slice().sort(function (a, b) {
    if (sortType === "updated") {
      var updateA = a.lastUpdateDate ? new Date(a.lastUpdateDate).getTime() : (a.releaseDate ? new Date(a.releaseDate).getTime() : 0);
      var updateB = b.lastUpdateDate ? new Date(b.lastUpdateDate).getTime() : (b.releaseDate ? new Date(b.releaseDate).getTime() : 0);
      return updateB - updateA;
    }
    if (sortType === "recent") {
      var dateA = a.releaseDate ? new Date(a.releaseDate).getTime() : 0;
      var dateB = b.releaseDate ? new Date(b.releaseDate).getTime() : 0;
      return dateB - dateA;
    }
    if (sortType === "heat") return (parseFloat(b.voteCount || b.vote_count) || 0) - (parseFloat(a.voteCount || a.vote_count) || 0);
    if (sortType === "trending") return (parseFloat(b.popularity) || 0) - (parseFloat(a.popularity) || 0);
    if (sortType === "rating") return (parseFloat(b.rating) || 0) - (parseFloat(a.rating) || 0);
    return 0;
  });
}

function pageOf(input) {
  var page = input && input.page && input.page.page;
  var n = Number(page);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

// 返回 {items, next?}：Conflux 的翻页 token 是 {type:"page", page}。
function paginate(list, page, pageSize) {
  var size = pageSize || 24;
  var start = (page - 1) * size;
  var items = (list || []).slice(start, start + size);
  var result = { items: items };
  if ((list || []).length > start + size) result.next = { type: "page", page: page + 1 };
  return result;
}

function listItemFromRaw(raw, locale) {
  if (!raw || raw.type === "text") return raw && raw.type === "text" ? null : null;
  var tmdbId = Number(raw.tmdbId || raw.id);
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
  var mediaType = raw.mediaType === "movie" ? "movie" : "tv";
  // 动画疯那份 JSON 没有 title/poster，只有 sourceTitle/tmdbId：
  // ListItem 的 title 必须是字符串，所以这里用 sourceTitle /
  // displayTitle / tmdbTitle 兜底，海报留空时由 App 的 TMDB 平台数据决定。
  var item = {
    ref: { source: "tmdb", id: String(tmdbId), mediaType: mediaType },
    title: pickTitle(raw, locale),
    rating: toNumber(raw.rating, undefined),
    releaseDate: raw.releaseDate || undefined,
    genre: raw.genreTitle || undefined,
    images: {}
  };
  if (raw.description) { item.description = raw.description; item.overview = raw.description; }
  if (raw.posterPath) item.images.poster = tmdbPoster(raw.posterPath);
  if (raw.backdropPath) item.images.backdrop = tmdbBackdrop(raw.backdropPath);
  if (!item.images.poster && !item.images.backdrop) delete item.images;
  if (item.rating == null) delete item.rating;
  if (!item.releaseDate) delete item.releaseDate;
  if (!item.genre) delete item.genre;
  return item;
}

function toListItems(list, locale) {
  return (list || []).map(function (raw) { return listItemFromRaw(raw, locale); }).filter(Boolean);
}

function toListItemsPage(list, page, pageSize, locale) {
  var p = paginate(list, page, pageSize);
  return { items: toListItems(p.items, locale), next: p.next };
}

// ---- 豆瓣 ----
async function loadDouban(ctx, input) {
  var params = (input && input.params) || {};
  var data = await fetchJson(ctx, "douban-hot.json");
  var list = (data && data[params.channel || "tv"]) || [];
  list = sortList(list, params.sort_type);
  var page = pageOf(input);
  if (params.airing !== "on") return toListItemsPage(list, page, 24, ctx.locale);
  // airing=on：保留更新集数/首播日，改用 url 条目，详情由本包 detail 还原。
  var paged = paginate(list, page, 24);
  var items = paged.items.map(function (raw) {
    var base = listItemFromRaw(raw, ctx.locale);
    if (!base) return null;
    var mediaType = raw.mediaType || "tv";
    var link = "douban-airing:" + mediaType + ":" + String(Number(raw.tmdbId || raw.id));
    var premiere = mediaType === "tv" && /^\d{4}-\d{2}-\d{2}$/.test(raw.releaseDate || "") ? "首播：" + raw.releaseDate : "";
    var description = raw.episodeText || premiere
      ? [raw.episodeText, premiere, raw.description].filter(Boolean).join("\n")
      : raw.description;
    return {
      ref: { source: "url", id: link, mediaType: mediaType },
      title: pickTitle(raw, ctx.locale),
      description: description,
      overview: description,
      rating: toNumber(raw.rating, undefined),
      releaseDate: raw.releaseDate || undefined,
      genre: raw.genreTitle || undefined,
      images: base.images || undefined
    };
  }).filter(Boolean);
  return { items: items, next: paged.next };
}

// ---- 各平台剧场 ----
async function loadTheater(ctx, input) {
  var params = (input && input.params) || {};
  var data = await fetchJson(ctx, "theater-data.json");
  var brand = params.brand || "迷雾剧场";
  var status = params.status || "all";
  var brandData = data && data[brand];
  if (!brandData) return { items: [] };
  var list = [];
  if (status === "aired") list = brandData.aired || [];
  else if (status === "upcoming") list = brandData.upcoming || [];
  else list = (brandData.upcoming || []).concat(brandData.aired || []);
  list = sortList(list, params.sort_type);
  return toListItemsPage(list, pageOf(input), 24, ctx.locale);
}

// ---- 热门番剧 ----
async function loadBangumi(ctx, input) {
  var params = (input && input.params) || {};
  var data = await fetchJson(ctx, "bangumi-hot.json");
  var list = (data && (data.hot_anime || data.items)) || [];
  if (params.genre) {
    var genreNames = { "28": "动作", "12": "冒险", "16": "动画", "35": "喜剧", "14": "奇幻", "18": "剧情", "878": "科幻", "9648": "悬疑" };
    var genreName = genreNames[params.genre];
    if (genreName) list = list.filter(function (item) { return String(item.genreTitle || "").indexOf(genreName) !== -1; });
  }
  list = sortList(list, params.sort_type);
  return toListItemsPage(list, pageOf(input), 24, ctx.locale);
}

// ---- 芒果TV热榜 ----
async function loadMangoTV(ctx, input) {
  var params = (input && input.params) || {};
  var data = await fetchJson(ctx, "mgtv-hot.json");
  var list = (data && data[params.sort_by || "tv"]) || [];
  list = sortList(list, params.sort_type);
  return toListItemsPage(list, pageOf(input), 24, ctx.locale);
}

// ---- 骨朵热榜 ----
async function loadGuduo(ctx, input) {
  var params = (input && input.params) || {};
  var data = await fetchJson(ctx, "guduo-hot.json");
  var list = (data && data.categories && data.categories[params.category || "剧集"]) || [];
  return toListItemsPage(list, pageOf(input), 24, ctx.locale);
}

// ---- 动画疯人气榜 ----
async function loadAniGamer(ctx, input) {
  var params = (input && input.params) || {};
  try {
    var data = await fetchJson(ctx, "anigamer-hot.json");
    if (!data || !data.lists) throw new Error("动画疯榜单 JSON 格式不正确");
    var sort = params.sort === "yearly" ? "yearly" : "monthly";
    var filter = ["tags", "categories", "targets"].indexOf(params.filter) !== -1 ? params.filter : "all";
    var values = { tags: ["動作", "冒險", "奇幻", "異世界", "科幻", "校園", "喜劇", "戀愛", "懸疑", "運動", "特攝", "BL", "GL"], categories: ["電影", "OVA", "雙語", "泡麵番", "真人演出"], targets: ["闔家觀賞", "付費會員", "年齡限制"] };
    var selectedValue = filter === "tags" ? params.tag : filter === "categories" ? params.category : params.target;
    var pageLimit = sort === "monthly" && filter !== "all" ? 3 : 5;
    var page = Math.min(pageLimit, Math.max(1, pageOf(input)));
    var list = sort === "monthly" && filter !== "all" && values[filter].indexOf(selectedValue) !== -1
      ? ((data.filters && data.filters.monthly && data.filters.monthly[filter] && data.filters.monthly[filter][selectedValue] && data.filters.monthly[filter][selectedValue][String(page)]) || [])
      : ((data.lists[sort] && data.lists[sort][String(page)]) || []);
    list = await enrichAniGamer(ctx, list);
    var result = { items: toListItems(list, ctx.locale) };
    if (page < pageLimit) result.next = { type: "page", page: page + 1 };
    return result;
  } catch (error) {
    var reason = (error && error.message) || String(error);
    try {
      var status = await fetchJson(ctx, "anigamer-status.json");
      if (status && status.ok === false && status.reason) reason = status.reason;
    } catch (e) { /* 状态文件读不到就用原来的 reason */ }
    console.error("[loadAniGamer] 失败: " + reason);
    throw new Error("动画疯榜单更新失败：" + reason);
  }
}

// ---- FlixPatrol ----
async function loadFlixPatrol(ctx, input) {
  var params = (input && input.params) || {};
  var allowedCountries = ["world", "united-states", "taiwan", "hong-kong", "singapore", "south-korea", "japan"];
  var country = allowedCountries.indexOf(params.country) !== -1 ? params.country : "united-states";
  var data = await fetchJson(ctx, "flixpatrol/" + country + ".json");
  if (!data || !data.platforms) return { items: [] };
  var chart = ["all", "movies", "tv", "overall", "kids_movies", "kids_tv"].indexOf(params.chart) !== -1 ? params.chart : "all";
  var collect = function (platform) {
    var charts = (platform && platform.charts) || {};
    return chart === "all" ? (charts.movies || []).concat(charts.tv || []) : (charts[chart] || []);
  };
  var list = [];
  if (params.platform === "all") {
    Object.keys(data.platforms).forEach(function (key) { list = list.concat(collect(data.platforms[key])); });
  } else {
    var platform = data.platforms[params.platform || "netflix"];
    if (!platform) return { items: [] };
    list = collect(platform);
  }
  var unique = [], seen = {};
  list.forEach(function (item) {
    var key = (item.mediaType || "tv") + ":" + (item.tmdbId || item.id || item.title);
    if (seen[key]) return;
    seen[key] = true;
    unique.push(item);
  });
  return toListItemsPage(unique, pageOf(input), 24, ctx.locale);
}

// ---- 爱优腾芒哔-看点 ----
function teaserTags(entry) {
var tags = (entry && entry.tags) || [];
return Array.isArray(tags)? tags: [];
}

var TEASER_LOW_AGE_TITLE = /(?:宝宝巴士|贝乐虎|儿歌|睡前故事|学龄前|亲子|早教|低幼|幼儿|启蒙|识字|红小豆|开心锤锤|叶罗丽|熊出没|喜羊羊|京剧猫|熊猫和小鼹鼠|不白吃|哆啦A梦|蜡笔小新|海绵宝宝|小猪佩奇|汪汪队|超级飞侠|巴啦啦小魔仙|大神探诸葛九九|诸葛九九|U探泰拉)/;
var TEASER_LIVE_ACTION_TITLE = /(?:大周第一婿|真假千金)/;
var TEASER_NON_CN_TITLE = /(?:灌篮高手|鬼灭之刃|名侦探柯南|龙珠|奥特曼|神奇数字马戏团|海贼王|火影忍者|咒术回战|进击的巨人|间谍过家家|排球少年|黑子的篮球|数码宝贝|宝可梦|宠物小精灵)/;

function teaserIsLowAge(entry) {
if (!entry) return false;
var title = String(entry.displayTitle || entry.title || "");
if (TEASER_LOW_AGE_TITLE.test(title)) return true;
return teaserTags(entry).some(function (tag) { return /儿童|Kids|少儿/i.test(String(tag));});
}

function teaserTmdbIsAnime(entry) {
var ids = (entry && (entry.genreIds || entry.genre_ids)) || [];
return Array.isArray(ids) && ids.some(function (id) { return Number(id) === 16;});
}

function teaserIsForeign(entry) {
var regions = ((entry && (entry.originCountry || entry.origin_country)) || [])
.map(function (code) { return String(code || "").trim();}).filter(Boolean);
if (regions.length &&!regions.some(function (code) { return ["CN", "HK", "MO", "TW"].indexOf(code)!== -1;})) return true;
return TEASER_NON_CN_TITLE.test(String((entry && (entry.displayTitle || entry.title)) || ""));
}

function teaserMatches(entry, filter) {
if (!filter || filter === "all") return true;
var tags = teaserTags(entry);
if (tags.indexOf(filter)!== -1) return true;
return filter === entry.genre;
}

function teaserSort(list, sort) {
var copy = list.slice();
if (sort === "updated") return copy.sort(function (a, b) { return String(b.lastUpdateDate || b.releaseDate || "").localeCompare(String(a.lastUpdateDate || a.releaseDate || ""));});
if (sort === "new") return copy.sort(function (a, b) { return String(b.releaseDate || "").localeCompare(String(a.releaseDate || ""));});
if (sort === "rating") return copy.sort(function (a, b) { return (Number(b.rating) || 0) - (Number(a.rating) || 0);});
if (sort === "heat") return copy.sort(function (a, b) { return (Number(b.popularity) || 0) - (Number(a.popularity) || 0);});
return copy;
}

function teaserPriority(entry) {
return (String(entry.teaser || "").trim()? 5: 0) + ({ qq: 4, iq: 3, bili: 2, yk: 1}[entry.source] || 0);
}

function teaserDedupe(entries) {
var seen = {};
var out = [];
entries.forEach(function (entry) {
var id = Number(entry.tmdbId);
if (!Number.isFinite(id) || id <= 0 ||!(entry.posterPath || entry.backdropPath)) return;
var key = (entry.mediaType === "movie"? "movie": "tv") + "." + id;
var current = seen[key];
if (!current) { seen[key] = entry; out.push(entry); return;}
var primary = teaserPriority(entry) > teaserPriority(current)? entry: current;
var extra = primary === entry? current: entry;
var merged = Object.assign({}, primary);
Object.keys(extra).forEach(function (field) {
if (merged[field] == null || merged[field] === "" || (Array.isArray(merged[field]) &&!merged[field].length)) merged[field] = extra[field];
});
merged.tags = Array.from(new Set(teaserTags(primary).concat(teaserTags(extra))));
merged.alsoOn = Array.from(new Set((primary.alsoOn || []).concat(extra.alsoOn || [], [primary.source, extra.source]).filter(Boolean))).sort();
merged.lastUpdateDate = [primary.lastUpdateDate || "", extra.lastUpdateDate || ""].sort().pop();
seen[key] = merged;
var idx = out.indexOf(current);
if (idx!== -1) out[idx] = merged;
});
return out;
}

/* 芒果TV 现场抓取：芒果片库列表按地区返回不同内容，GitHub Actions 的海外 IP
看不到国内新剧，所以芒果不走 List 仓库，改在用户设备上现场抓。 */
var MG_API = "https://pianku.api.mgtv.com/rider/list/pcweb/v3";
var MG_CHANNELS = { tv: 2, movie: 3, variety: 1, anime: 50};

function mgTitleClean(value) {
return String(value || "")
.replace(/普通话版?|国语版?|粤语版?|日语版?|中配版?|原声版?|未删减版?|修复版?|重映版?|英语版?|台配版?|港配版?/g, "")
.replace(/第\s*[0-9一二三四五六七八九十百]+\s*[季期部篇]/g, "")
.replace(/年番|完结季|完结篇|特别篇|加更篇|衍生篇|番外篇|总篇|精华篇|爽看版|精编版|加更版|会员版|悠享版|抢先版|完整版|导演剪辑版|速看版|高能版|纯享版|竖屏版|横屏版|特辑|大结局|升级版|重逢版/g, "")
.replace(/[（(][^)）]*[)）]|\[[^\]]*\]|]*】/g, "")
.replace(/[\s·・]*(?:更新|更新中)$/, "").replace(/[\s·・]+$/, "").trim();
}

async function mgFetchList(ctx, channelKey) {
var channelId = MG_CHANNELS[channelKey];
if (!channelId) return [];
var url = MG_API + "?allowedRC=1&platform=pcweb&channelId=" + channelId + "&pn=1&pc=30&hudong=1&_support=10000000&sort=c1";
var res = await ctx.http.get(url, { headers: { Referer: "https://www.mgtv.com/lib/" + channelId, accept: "application/json"}});
var status = res && res.status!= null? Number(res.status): 200;
if (status < 200 || status >= 300) return [];
var body = res && res.data;
if (typeof body === "string") { try { body = JSON.parse(body);} catch (e) { return [];}}
return (body && body.data && body.data.hitDocs) || [];
}

function mgPickTeaser(doc, channelKey) {
var subtitle = String(doc.subtitle || "").trim();
if ((channelKey === "variety" || channelKey === "anime") && subtitle && subtitle.indexOf(",") < 0 && subtitle.indexOf("，") < 0 && subtitle.length <= 20) return subtitle;
var story = String(doc.story || "").trim();
if (!story) return "";
var clauses = story.split(/[，；。！？]/).map(function (s) { return s.trim();}).filter(function (s) { return s.length >= 4;});
var full = clauses.filter(function (s) { return s.length <= 16;});
if (full.length) {
var best = full.reduce(function (a, b) { return b.length > a.length? b: a;});
if (best.length < 10) {
for (var i = 1; i < clauses.length; i++) {
var joined = clauses[0] + "，" + clauses[i];
if (joined.length <= 16) { best = joined; break;}
}
}
return best + "。";
}
if (clauses.length) return clauses.reduce(function (a, b) { return b.length < a.length? b: a;}).slice(0, 15) + "…";
return story.slice(0, 15) + "…";
}

// Conflux 没有 Widget.tmdb：TMDB 匹配走 api.themoviedb.org，需要包设置里的 Key。
// 不填 Key 就返回 null，跳过这条芒果现场抓取，不影响预抓数据。
async function tmdbSearch(ctx, kind, query) {
var apiKey = ctx && ctx.settings && ctx.settings.tmdbApiKey? String(ctx.settings.tmdbApiKey).trim(): "";
if (!apiKey) return null;
var res = await ctx.http.get(TMDB_API_BASE + "search/" + kind, {
query: { api_key: apiKey, query: query, language: "zh-CN", include_adult: "false"}
});
var status = res && res.status!= null? Number(res.status): 200;
if (status < 200 || status >= 300) return null;
var body = res && res.data;
if (typeof body === "string") { try { body = JSON.parse(body);} catch (e) { return null;}}
return body;
}

async function tmdbDetail(ctx, kind, id) {
var apiKey = ctx && ctx.settings && ctx.settings.tmdbApiKey? String(ctx.settings.tmdbApiKey).trim(): "";
if (!apiKey) return null;
var res = await ctx.http.get(TMDB_API_BASE + kind + "/" + id, {
query: { api_key: apiKey, language: "zh-CN"}, cacheTtlSeconds: 86400
});
var status = res && res.status!= null? Number(res.status): 200;
if (status < 200 || status >= 300) return null;
var body = res && res.data;
if (typeof body === "string") { try { body = JSON.parse(body);} catch (e) { return null;}}
return body;
}

// 动画疯的条目没有海报；有 TMDB Key 时批量补（4 个一组），
// 失败就留空，不影响榜单。没 Key 时直接返回原列表。
async function enrichAniGamer(ctx, list) {
var apiKey = ctx && ctx.settings && ctx.settings.tmdbApiKey? String(ctx.settings.tmdbApiKey).trim(): "";
if (!apiKey || !list.length) return list;
for (var start = 0; start < list.length; start += 4) {
var batch = list.slice(start, start + 4);
var results = await Promise.all(batch.map(function (entry) {
return tmdbDetail(ctx, entry.mediaType || "tv", Number(entry.tmdbId || entry.id)).catch(function () { return null; });
}));
results.forEach(function (detail, idx) {
if (!detail) return;
var entry = batch[idx];
if (!entry.posterPath && detail.poster_path) entry.posterPath = detail.poster_path;
if (!entry.backdropPath && detail.backdrop_path) entry.backdropPath = detail.backdrop_path;
if (!entry.description && detail.overview) entry.description = detail.overview;
});
}
return list;
}

function titleScore(a, b) {
if (!a ||!b) return 0;
if (a === b) return 1;
var grams = function (s) { var o = {}; for (var i = 0; i < s.length - 1; i++) o[s.slice(i, i + 2)] = true; if (s.length === 1) o[s] = true; return o;};
var ga = grams(a), gb = grams(b), shared = 0, sizeA = 0, sizeB = 0;
Object.keys(ga).forEach(function (g) { sizeA++; if (gb[g]) shared++;});
Object.keys(gb).forEach(function () { sizeB++;});
return sizeA && sizeB? shared / (sizeA + sizeB - shared): 0;
}

async function mgMatch(ctx, entry, kind, requireChina) {
var name = mgTitleClean(entry.title);
if (!name) return null;
var body;
try { body = await tmdbSearch(ctx, kind, name);} catch (e) { console.warn("[mgLive] TMDB search failed: " + (e && e.message? e.message: String(e))); return null;}
if (!body) return null;
var year = String(entry.year || "");
var best = null, bestScore = 0;
(body.results || []).forEach(function (result) {
if (!result ||!result.id) return;
var regions = result.origin_country || [];
if (requireChina && regions.length &&!regions.some(function (r) { return ["CN", "HK", "MO", "TW"].indexOf(r)!== -1;})) return;
var titles = [result.name, result.title, result.original_name, result.original_title].filter(Boolean);
var score = 0;
titles.forEach(function (t) {
var a = name.replace(/[^\w\u4e00-\u9fa5]+/g, ""), b = String(t).replace(/[^\w\u4e00-\u9fa5]+/g, "");
if (!a ||!b) return;
score = Math.max(score, titleScore(a, b));
});
var date = String(result.first_air_date || result.release_date || "");
if (year && date.slice(0, 4) === year) score += 0.5;
score += Math.min(0.2, (result.popularity || 0) / 5000);
if (score > bestScore) { bestScore = score; best = result;}
});
if (!best || bestScore < 0.72) return null;
var origin = Array.isArray(best.origin_country)? best.origin_country: [];
if (requireChina &&!origin.length) {
try {
var detail = await tmdbDetail(ctx, kind, best.id);
origin = detail && Array.isArray(detail.origin_country)? detail.origin_country: [];
} catch (e) { console.warn("[mgLive] TMDB detail failed: " + (e && e.message? e.message: String(e)));}
}
if (requireChina && origin.length &&!origin.some(function (r) { return ["CN", "HK", "MO", "TW"].indexOf(r)!== -1;})) return null;
var poster = best.poster_path || "", backdrop = best.backdrop_path || "";
if (!poster &&!backdrop) return null;
return {
tmdbId: best.id, mediaType: kind,
posterPath: poster, backdropPath: backdrop,
genreIds: Array.isArray(best.genre_ids)? best.genre_ids: [],
originCountry: origin,
releaseDate: String(best.first_air_date || best.release_date || ""),
lastUpdateDate: entry.lastUpdateDate || String(best.first_air_date || best.release_date || ""),
rating: best.vote_average || 0,
popularity: best.popularity || 0
};
}

async function mgLiveEntries(ctx, channelKey) {
var docs = await mgFetchList(ctx, channelKey);
var kind = channelKey === "movie"? "movie": "tv";
var entries = [];
docs.forEach(function (doc) {
var title = mgTitleClean(doc.title);
var cid = "mg" + String(doc.clipId || "");
if (!title || entries.some(function (e) { return e.cid === cid;})) return;
if (channelKey === "anime" && teaserIsLowAge({ title: title})) return;
entries.push({
source: "mgtv", cid: cid,
title: title,
teaser: mgPickTeaser(doc, channelKey),
year: String(doc.year || ""),
episodeText: String(doc.updateInfo || ""),
lastUpdateDate: String(doc.se_updateTime || "").slice(0, 10),
tags: String(doc.kind || "").split(/[,，、/|]/).map(function (s) { return s.trim();}).filter(Boolean)
});
});
var out = [];
for (var i = 0; i < entries.length; i++) {
var entry = entries[i];
var hit = await mgMatch(ctx, entry, kind, channelKey === "anime");
if (!hit) continue;
if (channelKey === "anime") {
var ids = (hit.genreIds || []).map(Number);
if (!teaserTmdbIsAnime(hit) || ids.indexOf(10762)!== -1 || teaserIsLowAge(Object.assign({}, entry, hit))) continue;
}
out.push(Object.assign({}, entry, hit));
}
return out;
}

async function loadQqTeaserMerged(ctx, input) {
var params = (input && input.params) || {};
var data = await fetchJson(ctx, "qq-teaser.json").catch(function () { return null;});
var allowed = ["tv", "movie", "variety", "anime"];
var channel = allowed.indexOf(params.channel)!== -1? params.channel: "tv";
var base = data? ((data.channels || {})[channel] || []): [];
var mg = [];
try { mg = await mgLiveEntries(ctx, channel);} catch (error) { console.error("[mgLive] 失败: " + (error && error.message? error.message: String(error)));}
if (!data &&!mg.length) throw unavailable("看点加载失败，请检查网络连线");
var merged = teaserDedupe(base.concat(mg));
if (channel === "anime") {
merged = merged.filter(function (entry) {
return!teaserIsLowAge(entry) &&!teaserIsForeign(entry) &&!TEASER_LIVE_ACTION_TITLE.test(String(entry.displayTitle || entry.title || ""));
});
}
var filter = params.tag && params.tag!== "all"? String(params.tag): "";
var sort = ["heat", "updated", "new", "rating"].indexOf(params.sort)!== -1? params.sort: "heat";
var sorted = teaserSort(merged.filter(function (entry) { return teaserMatches(entry, filter);}), sort);
var page = Math.max(1, parseInt(params.page, 10) || pageOf(input) || 1);
// 注意：page 参数在 Conflux 里由 input.page 提供；这里兼容两种写法。
var paged = paginate(sorted, page, 12);
var items = paged.items.map(function (entry) {
var mediaType = entry.mediaType === "movie"? "movie": "tv";
var tmdbId = Number(entry.tmdbId);
if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
return {
ref: { source: "tmdb", id: String(tmdbId), mediaType: mediaType},
title: mgTitleClean(pickTitle(entry, ctx.locale)),
description: entry.teaser || "",
overview: entry.teaser || "",
rating: Number(entry.rating) > 0? Number(entry.rating): undefined,
releaseDate: entry.releaseDate || undefined,
genre: teaserTags(entry).join(" / ") || undefined,
images: {
poster: tmdbPoster(entry.posterPath),
backdrop: tmdbBackdrop(entry.backdropPath) || tmdbPoster(entry.posterPath)
}
};
}).filter(Boolean);
return { items: items, next: paged.next};
}

// 旧首页包仍绑定 loadQqTeaser 这个名字：Conflux 里没有这个入口，
// 保留函数只是为了让读代码的人知道它等价于 loadQqTeaserMerged。
async function loadQqTeaser(ctx, input) {
return loadQqTeaserMerged(ctx, input);
}

// ---- 详情：官方 sample（bangumi.js）的做法是自己提供 detail，不依赖
// App 内置匹配。这里也一样：accepts 包含 tmdb 和 url，同包优先，
// 按 tmdbId + mediaType 在全部 List 数据文件里找回原始条目，返回
// 完整 DetailItem；找不到才返回 null（协议里 null = 条目不存在）。
function seasonOfHub(title) {
  var match = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部期]/.exec(String(title || ""));
  if (match) return /^\d+$/.test(match[1]) ? Number(match[1]) : (cnNumberHub(match[1]) || 1);
  var plain = /([一二三四五六七八九十]+)季/.exec(String(title || ""));
  if (plain) return cnNumberHub(plain[1]) || 1;
  return 1;
}

function cnNumberHub(text) {
  var digits = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9};
  if (text === "十") return 10;
  if (text.length === 1) return digits[text] || 0;
  if (text[0] === "十") return 10 + (digits[text[1]] || 0);
  if (text[1] === "十") return (digits[text[0]] || 0) * 10 + (digits[text[2]] || 0);
  return 0;
}

// 剧集详情必须带 episodes，否则详情页没有选集入口，
// 用户指南写明：剧集要播放，必须带具体集信息或在详情页选过一集。
// List 数据只有 episodeText（“更新至7集”“全26集”），按它生成选集。
function episodesOfHub(raw, ref) {
  if ((raw.mediaType || "tv") === "movie") return undefined;
  var match = /(\d+)\s*(?:集|话|話|期)/.exec(String(raw.episodeText || ""));
  if (!match) return undefined;
  var count = Math.min(200, Number(match[1]) || 0);
  if (count <= 0) return undefined;
  var season = seasonOfHub(raw.title || raw.sourceTitle || raw.displayTitle || "");
  var episodes = [];
  for (var i = 1; i <= count; i++) {
    episodes.push({ season: season, episode: i, title: "第" + i + "集", ref: ref });
  }
  return episodes;
}

function detailItemFromRaw(raw, ref, locale) {
  var title = pickTitle(raw, locale);
  var poster = tmdbPoster(raw.posterPath);
  var backdrop = tmdbBackdrop(raw.backdropPath);
  var item = {
    ref: ref,
    title: title,
    description: raw.description || raw.teaser || "",
    overview: raw.description || raw.teaser || "",
    rating: toNumber(raw.rating, undefined),
    releaseDate: raw.releaseDate || undefined,
    genre: raw.genreTitle || (raw.tags ? teaserTags(raw).slice(0, 3).join(" / ") : undefined) || undefined
  };
  if (item.rating == null) delete item.rating;
  if (!item.releaseDate) delete item.releaseDate;
  if (!item.genre) delete item.genre;
  if (!item.description) { delete item.description; delete item.overview; }
  var genreList = String(raw.genreTitle || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  if (genreList.length) item.genres = genreList.map(function (t) { return { id: t, title: t }; });
  if (poster || backdrop) item.images = { poster: poster, backdrop: backdrop, detailPoster: backdrop || poster };
  var episodes = episodesOfHub(raw, ref);
  if (episodes) item.episodes = episodes;
  return item;
}

function findInTree(data, tmdbId, mediaType) {
  var found = null;
  function walk(v) {
    if (found || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) { walk(v[i]); if (found) return; }
      return;
    }
    if (v.tmdbId != null || v.id != null) {
      if (Number(v.tmdbId || v.id) === tmdbId && (v.mediaType || "tv") === mediaType && (v.title || v.sourceTitle)) { found = v; return; }
    }
    var keys = Object.keys(v);
    for (var k = 0; k < keys.length; k++) { walk(v[keys[k]]); if (found) return; }
  }
  walk(data);
  return found;
}

var DETAIL_FILES = ["douban-hot.json", "qq-teaser.json", "theater-data.json", "bangumi-hot.json", "mgtv-hot.json", "guduo-hot.json"];
var FLIX_COUNTRIES = ["united-states", "world", "taiwan", "hong-kong", "singapore", "south-korea", "japan"];

function episodeCountOfHub(raw) {
  var match = /(\d+)\s*(?:集|话|話|期)/.exec(String((raw && raw.episodeText) || ""));
  return match ? Number(match[1]) || 0 : 0;
}

async function findRawByTmdb(ctx, tmdbId, mediaType) {
  var files = DETAIL_FILES.slice();
  for (var i = 0; i < FLIX_COUNTRIES.length; i++) files.push("flixpatrol/" + FLIX_COUNTRIES[i] + ".json");
  // 同一部剧可能在多个文件里，集数快照新旧不一（豆瓣说云初令 5 集，
  // 看点说 7 集）：取集数最多的那份，选集才不会少。动画疯没有
  // episodeText，起不到这个作用，只在前面都没找到时才查它。
  var best = null, bestCount = -1;
  for (var j = 0; j < files.length; j++) {
    var data;
    try { data = await fetchJson(ctx, files[j], 3600); } catch (e) { continue; }
    var raw = findInTree(data, tmdbId, mediaType);
    if (!raw) continue;
    var count = episodeCountOfHub(raw);
    if (count > bestCount) { best = raw; bestCount = count; }
    if (!best) best = raw;
  }
  if (best) return best;
  try {
    var ani = await fetchJson(ctx, "anigamer-hot.json", 3600);
    return findInTree(ani, tmdbId, mediaType);
  } catch (e) { return null; }
}

async function loadDetailCon(ctx, input) {
  var ref = (input && input.ref) || {};
  var mediaType, tmdbId;
  if (ref.source === "tmdb") {
    tmdbId = Number(ref.id);
    mediaType = ref.mediaType === "movie" ? "movie" : "tv";
    if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
  } else if (ref.source === "url") {
    var match = /^(?:tmdb|douban-airing):(movie|tv):(\d+)$/.exec(String(ref.id || ""));
    if (!match) return null;
    mediaType = match[1]; tmdbId = Number(match[2]);
  } else {
    return null;
  }
  var raw = await findRawByTmdb(ctx, tmdbId, mediaType);
  if (raw) return detailItemFromRaw(raw, ref, ctx.locale);
  // 数据文件里没有：有 TMDB Key 就用 TMDB 详情接口补一个最小详情，
  // 否则返回 null，让 App 按协议处理。不要返回标题为空的 DetailItem。
  try {
    var detail = await tmdbDetail(ctx, mediaType, tmdbId);
    if (detail) {
      return {
        ref: ref,
        title: detail.name || detail.title || "",
        description: detail.overview || "",
        overview: detail.overview || "",
        rating: toNumber(detail.vote_average, undefined),
        releaseDate: detail.first_air_date || detail.release_date || undefined,
        images: {
          poster: tmdbPoster(detail.poster_path),
          backdrop: tmdbBackdrop(detail.backdrop_path),
          detailPoster: tmdbBackdrop(detail.backdrop_path) || tmdbPoster(detail.poster_path)
        }
      };
    }
  } catch (e) { /* 补不到就返回 null */ }
  return null;
}

var DOUBAN_CHANNELS = [
  { value: "tv", title: "全部劇集" },
  { value: "tv_domestic", title: "大陸劇集" },
  { value: "tv_american", title: "歐美劇集" },
  { value: "tv_japanese", title: "日本劇集" },
  { value: "tv_korean", title: "南韓劇集" },
  { value: "tv_animation", title: "動漫番劇" },
  { value: "tv_documentary", title: "紀錄片" },
  { value: "show_domestic", title: "大陸綜藝" },
  { value: "show_foreign", title: "國外綜藝" }
];

var SORT_TYPES = [
  { value: "default", title: "默認原序" },
  { value: "updated", title: "最近更新" },
  { value: "recent", title: "最近發佈" },
  { value: "heat", title: "熱度最高" },
  { value: "trending", title: "流行趨勢" },
  { value: "rating", title: "高分優先" }
];

definePackage({
  id: "makkapakka.hub_list_con",
  title: "平台剧场",
  version: "2.2.11",
  engine: 1,
  permissions: {
    network: [
      "https://raw.githubusercontent.com",
      "https://pianku.api.mgtv.com",
      "https://api.themoviedb.org"
    ]
  },
  settings: [
    {
      name: "tmdbApiKey",
      title: "TMDB API Key（可选）",
      type: "text",
      default: "",
      description: "用于芒果TV现场抓取时按标题匹配 TMDB，以及动画疯榜单补海报、详情页补数据；不填则跳过这些步骤，预抓榜单不受影响。"
    }
  ],
  extensions: [
    {
      type: "widget", id: "douban", title: "豆瓣熱榜",
      template: "poster-rail", cache: { ttlSeconds: 43200 },
      params: [
        { name: "channel", title: "榜單分類", type: "select", default: "tv", options: DOUBAN_CHANNELS },
        { name: "sort_type", title: "排序方式", type: "select", default: "default", options: SORT_TYPES },
        { name: "airing", title: "播出角標", type: "select", default: "off", options: [{ value: "off", title: "關閉（原榜單）" }, { value: "on", title: "顯示更新集數" }] }
      ],
      load: loadDouban
    },
    {
      type: "widget", id: "theater", title: "各平臺劇場",
      template: "poster-rail", cache: { ttlSeconds: 43200 },
      params: [
        { name: "brand", title: "劇場品牌", type: "select", default: "迷雾剧场", options: [
          { value: "迷雾剧场", title: "迷霧劇場" }, { value: "白夜剧场", title: "白夜劇場" },
          { value: "X剧场", title: "X劇場" }, { value: "玛卡巴卡的悬疑剧", title: "瑪卡的片單" },
          { value: "横屏短剧", title: "橫屏短劇" }, { value: "生花剧场", title: "生花劇場" },
          { value: "大家剧场", title: "大家劇場" }, { value: "小逗剧场", title: "小逗劇場" },
          { value: "十分剧场", title: "十分劇場" }, { value: "板凳单元", title: "板凳單元" },
          { value: "萤火单元", title: "螢火單元" }, { value: "正午阳光", title: "正午陽光" },
          { value: "恋恋剧场", title: "戀戀劇場" }, { value: "悬疑剧场", title: "懸疑劇場" },
          { value: "微尘剧场", title: "微塵劇場" }
        ] },
        { name: "status", title: "播出狀態", type: "select", default: "all", options: [
          { value: "all", title: "全部" }, { value: "aired", title: "已開播" }, { value: "upcoming", title: "即將推出" }
        ] },
        { name: "sort_type", title: "排序方式", type: "select", default: "default", options: SORT_TYPES }
      ],
      load: loadTheater
    },
    {
      type: "widget", id: "bangumi", title: "熱門番劇",
      template: "poster-rail", cache: { ttlSeconds: 43200 },
      params: [
        { name: "genre", title: "番劇類型", type: "select", default: "", options: [
          { value: "", title: "全部" }, { value: "28", title: "動作" }, { value: "12", title: "冒險" },
          { value: "16", title: "動畫" }, { value: "35", title: "喜劇" }, { value: "14", title: "奇幻" },
          { value: "18", title: "劇情" }, { value: "878", title: "科幻" }, { value: "9648", title: "懸疑" }
        ] },
        { name: "sort_type", title: "排序方式", type: "select", default: "default", options: SORT_TYPES }
      ],
      load: loadBangumi
    },
    {
      type: "widget", id: "mango", title: "芒果TV熱榜",
      template: "poster-rail", cache: { ttlSeconds: 43200 },
      params: [
        { name: "sort_by", title: "類型", type: "select", default: "tv", options: [
          { value: "tv", title: "全部劇集" }, { value: "show", title: "王牌綜藝" }
        ] },
        { name: "sort_type", title: "排序方式", type: "select", default: "default", options: SORT_TYPES }
      ],
      load: loadMangoTV
    },
    {
      type: "widget", id: "flixpatrol", title: "流媒體 TOP 10",
      template: "ranked-rail", cache: { ttlSeconds: 3600 },
      params: [
        { name: "country", title: "國家/地區", type: "select", default: "united-states", options: [
          { value: "world", title: "全球" }, { value: "united-states", title: "美國" },
          { value: "taiwan", title: "台灣" }, { value: "hong-kong", title: "香港" },
          { value: "singapore", title: "新加坡" }, { value: "south-korea", title: "韓國" },
          { value: "japan", title: "日本" }
        ] },
        { name: "platform", title: "流媒體平台", type: "select", default: "netflix", options: [
          { value: "all", title: "全部平台" }, { value: "netflix", title: "Netflix" },
          { value: "disney", title: "Disney+" }, { value: "apple-tv", title: "Apple TV" },
          { value: "amazon-prime", title: "Amazon Prime" }, { value: "hbo-max", title: "HBO Max" },
          { value: "paramount-plus", title: "Paramount+" }, { value: "hulu", title: "Hulu" },
          { value: "peacock", title: "Peacock" }
        ] },
        { name: "chart", title: "榜單類型", type: "select", default: "all", options: [
          { value: "all", title: "電影 + 劇集" }, { value: "movies", title: "電影 TOP 10" },
          { value: "tv", title: "劇集 TOP 10" }, { value: "overall", title: "綜合 TOP 10" },
          { value: "kids_movies", title: "兒童電影" }, { value: "kids_tv", title: "兒童劇集" }
        ] }
      ],
      load: loadFlixPatrol
    },
    {
      type: "widget", id: "qq-teaser", title: "爱优腾芒哔-看点",
      template: "poster-rail", cache: { ttlSeconds: 43200 },
      params: [
        { name: "channel", title: "頻道", type: "select", default: "tv", options: [
          { value: "tv", title: "電視劇" }, { value: "movie", title: "電影" },
          { value: "anime", title: "動漫" }, { value: "variety", title: "綜藝" }
        ] },
        { name: "tag", title: "類型標籤", type: "text", default: "all", options: [
          { value: "all", title: "全部標籤" }, { value: "古裝", title: "古裝" },
          { value: "懸疑", title: "懸疑" }, { value: "愛情", title: "愛情" },
          { value: "喜劇", title: "喜劇" }, { value: "都市", title: "都市" },
          { value: "家庭", title: "家庭" }, { value: "動作", title: "動作" },
          { value: "科幻", title: "科幻" }, { value: "動畫", title: "動畫" },
          { value: "哔哩哔哩国创", title: "哔哩哔哩国创" }, { value: "遊戲節目", title: "遊戲節目" },
          { value: "真人秀", title: "真人秀" }, { value: "紀錄", title: "紀錄" }
        ] },
        { name: "sort", title: "排序", type: "select", default: "heat", options: [
          { value: "heat", title: "熱度優先" }, { value: "updated", title: "最近更新" },
          { value: "new", title: "最新上線" }, { value: "rating", title: "高分優先" }
        ] }
      ],
      load: loadQqTeaserMerged
    },
    {
      type: "widget", id: "guduo", title: "骨朵熱榜",
      template: "poster-rail", cache: { ttlSeconds: 21600 },
      params: [
        { name: "category", title: "榜單分類", type: "select", default: "剧集", options: [
          { value: "剧集", title: "陸劇" }, { value: "动漫", title: "國漫" },
          { value: "综艺", title: "綜藝" }, { value: "电影", title: "電影" }
        ] }
      ],
      load: loadGuduo
    },
    {
      type: "widget", id: "anigamer", title: "動畫瘋人氣榜",
      template: "poster-rail", cache: { ttlSeconds: 3600 },
      params: [
        { name: "sort", title: "排序", type: "select", default: "monthly", options: [
          { value: "monthly", title: "月人氣排行" }, { value: "yearly", title: "年份排序" }
        ] },
        { name: "filter", title: "篩選方式", type: "select", default: "all", visibleWhen: { field: "sort", in: ["monthly"] }, options: [
          { value: "all", title: "全部" }, { value: "tags", title: "屬性" },
          { value: "categories", title: "類型" }, { value: "targets", title: "對象" }
        ] },
        { name: "tag", title: "屬性", type: "select", default: "動作", visibleWhen: { field: "filter", in: ["tags"] }, options: [
          { value: "動作", title: "動作" }, { value: "冒險", title: "冒險" }, { value: "奇幻", title: "奇幻" },
          { value: "異世界", title: "異世界" }, { value: "科幻", title: "科幻" }, { value: "校園", title: "校園" },
          { value: "喜劇", title: "喜劇" }, { value: "戀愛", title: "戀愛" }, { value: "懸疑", title: "懸疑" },
          { value: "運動", title: "運動" }, { value: "特攝", title: "特攝" }, { value: "BL", title: "BL" },
          { value: "GL", title: "GL" }
        ] },
        { name: "category", title: "類型", type: "select", default: "電影", visibleWhen: { field: "filter", in: ["categories"] }, options: [
          { value: "電影", title: "電影" }, { value: "OVA", title: "OVA" }, { value: "雙語", title: "雙語" },
          { value: "泡麵番", title: "泡麵番" }, { value: "真人演出", title: "真人演出" }
        ] },
        { name: "target", title: "對象", type: "select", default: "闔家觀賞", visibleWhen: { field: "filter", in: ["targets"] }, options: [
          { value: "闔家觀賞", title: "闔家觀賞" }, { value: "付費會員", title: "付費會員" }, { value: "年齡限制", title: "年齡限制" }
        ] }
      ],
      load: loadAniGamer
    },
    {
      type: "detail", id: "main", title: "平台剧场详情",
      accepts: { sources: ["tmdb", "url"], mediaTypes: ["movie", "tv"] },
      cache: { ttlSeconds: 60 },
      load: loadDetailCon
    }
  ]
});
