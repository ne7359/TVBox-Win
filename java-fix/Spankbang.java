/*
 * 名称：SpankBang
 * 类名：com.github.catvod.spider.Spankbang
 * 配置：csp_Spankbang
 */
package com.github.catvod.spider;

import android.content.Context;

import com.github.catvod.bean.Class;
import com.github.catvod.bean.Result;
import com.github.catvod.bean.Vod;
import com.github.catvod.crawler.Spider;
import com.github.catvod.net.OkHttp;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;

import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * SpankBang（老版 API），api: csp_Spankbang。
 * ext 可选：{"host":"https://新域名","cookie":"..."} 或 host 字符串。
 *
 * 站点结构（2026-12 查证，依据 yt-dlp spankbang extractor 与公开资料，未实测）：
 * 1. 列表：首页为热门流；分类/标签与搜索同走 /s/{关键词}/（空格用 +），
 *    分页在路径后加页码 /s/{关键词}/{页}/，首页分页 /{页}/。
 *    若路径分页无结果，自动回退 ?page=N 再试。卡片为 .video-item，
 *    详情页 /{id}/video/{slug}。
 * 2. 详情直链多重提取：页面脚本 stream_url_{清晰度} 变量（yt-dlp 主路径）、
 *    stream_data JSON、data-streamkey POST /api/videos/stream 换直链
 *    （yt-dlp 兜底路径）、全页 m3u8/mp4 正则、og:video。
 * 3. 播放 parse(0) 直连并带详情页 Referer。
 *
 * 2026-12-27 修复版（加载不了页面）：
 * 1. fetch 不再每请求串行试 5 个域名（zh/www/裸域/m），那是加载
 *    超时的主因；改为配置域名优先、被反爬挑战时只兜底一个镜像
 *    spankbang.party，并记住能通的域名后续复用。
 * 2. 识别 Cloudflare 挑战页（含 challenge/just a moment 标记或
 *    页面过短且无 /video/ 链接），不再把挑战页当列表解析。
 * 3. stream 接口补 sb_csrf_session 参数与 X-CSRFToken 头（yt-dlp
 *    同款；旧版漏了这两样，接口必然失败）。该值从 ext cookie 里
 *    取（浏览器过验证后把 cookie 填进 ext），页面里有同名字段时
 *    也会尝试提取。
 * 4. Sec-Fetch-Site 与 Referer 对齐（详情/stream 请求为 same-origin）。
 * 注意：站点对普通请求有 Cloudflare 挑战 + 地区年龄验证，若仍
 * 加载不了，多半是网络出口被挑战，需换 ext host 镜像或填浏览器
 * cookie，不是选择器问题。
 */
public class Spankbang extends Spider {

    protected static final String UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

    protected String host = "https://spankbang.com";
    protected String cookie = "";
    private String lastDetailUrl = "";

    @Override
    public void init(Context context, String extend) throws Exception {
        super.init(context, extend);
        if (extend != null && !extend.trim().isEmpty()) {
            String ext = extend.trim();
            try {
                if (ext.startsWith("{")) {
                    JsonObject obj = JsonParser.parseString(ext).getAsJsonObject();
                    if (obj.has("host")) host = trimSlash(obj.get("host").getAsString());
                    if (obj.has("cookie")) cookie = obj.get("cookie").getAsString();
                } else {
                    host = trimSlash(ext);
                }
            } catch (Exception ignored) {
            }
        }
        if (cookie.isEmpty()) cookie = "age_verified=1; country=US";
    }

    private static String trimSlash(String s) {
        return s.endsWith("/") ? s.substring(0, s.length() - 1) : s;
    }

    private Map<String, String> headers() {
        return headers(host + "/");
    }

    private Map<String, String> headers(String referer) {
        Map<String, String> h = new HashMap<>();
        h.put("User-Agent", UA);
        h.put("Referer", referer);
        h.put("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
        h.put("Accept-Language", "en-US,en;q=0.9");
        h.put("Upgrade-Insecure-Requests", "1");
        h.put("Sec-Ch-Ua", "\"Chromium\";v=\"126\", \"Google Chrome\";v=\"126\", \"Not-A.Brand\";v=\"99\"");
        h.put("Sec-Ch-Ua-Mobile", "?0");
        h.put("Sec-Ch-Ua-Platform", "\"Windows\"");
        h.put("Sec-Fetch-Dest", "document");
        h.put("Sec-Fetch-Mode", "navigate");
        h.put("Sec-Fetch-Site", referer.equals(host + "/") ? "none" : "same-origin");
        h.put("Sec-Fetch-User", "?1");
        if (!cookie.isEmpty()) h.put("Cookie", cookie);
        return h;
    }

    private String workingBase = "";

    private String fetch(String url) {
        // 配置域名优先；被反爬挑战/无视频内容时只兜底一个镜像，
        // 并记住能通的域名。旧版串行试 5 个域名是加载超时的主因。
        String path = url.replaceFirst("^https?://[^/]+", "");
        if (path.isEmpty()) path = "/";
        java.util.List<String> bases = new java.util.ArrayList<>();
        if (!workingBase.isEmpty()) bases.add(workingBase);
        bases.add(host);
        if (!host.contains("spankbang.party")) bases.add("https://spankbang.party");
        String best = "";
        java.util.Set<String> tried = new java.util.HashSet<>();
        for (String base : bases) {
            String candidate = base + path;
            if (!tried.add(candidate)) continue;
            String html = OkHttp.string(candidate, headers(base + "/"));
            if (html == null || html.isEmpty()) continue;
            String lower = html.toLowerCase();
            boolean challenge = lower.contains("just a moment")
                    || lower.contains("challenge-platform")
                    || (html.length() < 5000 && !html.contains("/video/"));
            if (!challenge && html.contains("/video/")) {
                workingBase = base;
                return html;
            }
            if (!challenge && html.length() > best.length()) best = html;
        }
        return best;
    }

    private String abs(String url) {
        if (url == null || url.isEmpty()) return "";
        url = url.replace("\\/", "/").replace("&amp;", "&").trim();
        if (url.startsWith("http")) return url;
        if (url.startsWith("//")) return "https:" + url;
        return host + (url.startsWith("/") ? url : "/" + url);
    }

    @Override
    public String homeContent(boolean filter) throws Exception {
        List<Class> classes = new ArrayList<>();
        classes.add(new Class("trending_videos", "热门"));
        classes.add(new Class("new_videos", "最新"));
        classes.add(new Class("most_popular", "最受欢迎"));
        classes.add(new Class("s/milf", "MILF"));
        classes.add(new Class("s/amateur", "Amateur"));
        classes.add(new Class("s/anal", "Anal"));
        classes.add(new Class("s/asian", "Asian"));
        classes.add(new Class("s/ebony", "Ebony"));
        classes.add(new Class("s/lesbian", "Lesbian"));
        classes.add(new Class("s/hardcore", "Hardcore"));
        classes.add(new Class("s/blowjob", "Blowjob"));
        classes.add(new Class("s/big+tits", "Big Tits"));
        classes.add(new Class("s/japanese", "Japanese"));
        classes.add(new Class("s/homemade", "Homemade"));
        return Result.string(classes, parseList(fetch(host + "/")));
    }

    @Override
    public String homeVideoContent() throws Exception {
        return categoryContent("trending_videos", "1", false, new HashMap<>());
    }

    /** tid 为空是首页热门流；其余为 s/{关键词} 形式的分类/标签路径。 */
    private List<Vod> fetchList(String tid, int page) {
        String base = tid == null || tid.isEmpty() ? host + "/" : host + "/" + tid + "/";
        String url = page <= 1 ? base : base + page + "/";
        List<Vod> list = parseList(fetch(url));
        if (list.isEmpty() && page > 1) {
            list = parseList(fetch(base + "?page=" + page));
        }
        return list;
    }

    @Override
    public String categoryContent(String tid, String pg, boolean filter, HashMap<String, String> extend) throws Exception {
        int page = parsePage(pg);
        List<Vod> list = fetchList(tid, page);
        return Result.string(page, 999, list.size(), 999 * Math.max(list.size(), 1), list);
    }

    @Override
    public String searchContent(String key, boolean quick) throws Exception {
        return searchContent(key, quick, "1");
    }

    @Override
    public String searchContent(String key, boolean quick, String pg) throws Exception {
        int page = parsePage(pg);
        // SpankBang 搜索是 /s/{关键词}/，空格用 + 连接
        String kw = URLEncoder.encode(key.trim(), "UTF-8").replace("%20", "+");
        List<Vod> list = fetchList("s/" + kw, page);
        return Result.string(page, 999, list.size(), 999 * Math.max(list.size(), 1), list);
    }

    private static int parsePage(String pg) {
        try {
            return Math.max(1, Integer.parseInt(pg));
        } catch (Exception ignored) {
            return 1;
        }
    }

    private static final Pattern DETAIL = Pattern.compile("/[0-9a-z]+/(?:video|play)/");

    private List<Vod> parseList(String html) {
        List<Vod> list = new ArrayList<>();
        if (html == null || html.isEmpty()) return list;
        Document doc = Jsoup.parse(html, host);
        Map<String, Boolean> seen = new HashMap<>();
        for (Element card : doc.select("[data-testid=video-item], .video-item, .video-list .item, div[data-id]")) {
            Element a = card.selectFirst("a[href*=/video/]");
            if (a != null) addVod(list, seen, card, a);
        }
        {
            for (Element a : doc.select("a[href]")) {
                if (!DETAIL.matcher(a.attr("href")).find()) continue;
                Element card = a.parent();
                addVod(list, seen, card == null ? a : card, a);
            }
        }
        return list;
    }

    private void addVod(List<Vod> list, Map<String, Boolean> seen, Element card, Element a) {
        String href = abs(a.attr("href"));
        if (href.isEmpty() || seen.containsKey(href)) return;
        Element titleEl = card.selectFirst(".title a, a.title, .n a, h2 a, a[title]");
        String title = "";
        if (titleEl != null) {
            title = titleEl.attr("title").trim();
            if (title.isEmpty()) title = titleEl.text().trim();
        }
        if (title.isEmpty()) title = a.attr("title").trim();
        Element img = card.selectFirst("img");
        String pic = "";
        if (img != null) {
            for (String attr : new String[]{"data-src", "data-original", "data-lazy-src", "srcset", "src"}) {
                String v = img.attr(attr).trim();
                if (!v.isEmpty()) {
                    pic = abs(v.split("\\s+")[0]);
                    break;
                }
            }
            if (title.isEmpty()) title = img.attr("alt").trim();
        }
        Element dur = card.selectFirst("[data-testid=video-item-length], .duration, .length, .time, span.l");
        String remarks = dur == null ? "" : dur.text().trim();
        if (title.isEmpty()) {
            java.util.regex.Matcher sm = Pattern.compile("/video/([^/?#]+)").matcher(href);
            if (sm.find()) {
                try { title = java.net.URLDecoder.decode(sm.group(1).replace("+", " "), "UTF-8").trim(); }
                catch (Exception ignored) { title = sm.group(1).replace("+", " "); }
            }
        }
        if (!title.isEmpty()) {
            seen.put(href, Boolean.TRUE);
            list.add(new Vod(href, title, pic, remarks));
        }
    }

    private void putPlay(Map<String, String> plays, String label, String url) {
        if (url == null) return;
        url = abs(url);
        if (!url.startsWith("http")) return;
        if (plays.containsValue(url)) return;
        String name = label == null || label.isEmpty() ? "播放" : label;
        if (plays.containsKey(name)) name = name + "·" + (plays.size() + 1);
        plays.put(name, url);
    }

    /** 递归收集 JSON 里形如清晰度->URL 的直链。 */
    private void collectJsonPlays(Map<String, String> plays, JsonElement el, String label) {
        if (el == null) return;
        if (el.isJsonObject()) {
            for (Map.Entry<String, JsonElement> e : el.getAsJsonObject().entrySet()) {
                String key = e.getKey();
                String next = key.matches("(?i).*\\d{3,4}p.*|m3u8|mpd|hls")
                        ? key.replaceAll("(?i)stream_url_?", "") : label;
                collectJsonPlays(plays, e.getValue(), next);
            }
        } else if (el.isJsonArray()) {
            for (JsonElement item : el.getAsJsonArray()) collectJsonPlays(plays, item, label);
        } else if (el.isJsonPrimitive()) {
            String v = el.getAsString();
            if (v.startsWith("http") && (v.contains(".m3u8") || v.contains(".mp4"))) {
                putPlay(plays, label.isEmpty() ? (v.contains(".m3u8") ? "HLS" : "MP4") : label, v);
            }
        }
    }

    @Override
    public String detailContent(List<String> ids) throws Exception {
        String url = abs(ids.get(0));
        lastDetailUrl = url;
        String html = fetch(url);
        Document doc = Jsoup.parse(html, host);
        Vod vod = new Vod();
        vod.setVodId(url);
        Map<String, String> plays = new LinkedHashMap<>();

        // 1) stream_url_{清晰度} = '...' 脚本变量（yt-dlp 主路径）
        Matcher sv = Pattern.compile("stream_url_([^\\s=]+)\\s*=\\s*([\"'])((?:(?!\\2).)+)\\2")
                .matcher(html);
        while (sv.find()) {
            String label = sv.group(1);
            if (label.equalsIgnoreCase("m3u8")) label = "HLS";
            putPlay(plays, label, sv.group(3));
        }

        // 2) stream_data JSON
        if (plays.isEmpty()) {
            Matcher sd = Pattern.compile("stream_data\\s*=\\s*(\\{.+?\\})\\s*;")
                    .matcher(html);
            if (sd.find()) {
                try {
                    collectJsonPlays(plays, JsonParser.parseString(sd.group(1)), "");
                } catch (Exception ignored) {
                }
            }
        }

        // 3) data-streamkey -> POST /api/videos/stream（yt-dlp 兜底路径）
        if (plays.isEmpty()) {
            Matcher sk = Pattern.compile("data-streamkey\\s*=\\s*([\"'])((?:(?!\\1).)+)\\1")
                    .matcher(html);
            if (sk.find()) {
                try {
                    Map<String, String> params = new HashMap<>();
                    params.put("id", sk.group(2));
                    params.put("data", "0");
                    // stream 接口必须带 sb_csrf_session（yt-dlp 同款），
                    // 旧版漏了参数与 X-CSRFToken 头，接口必然失败。
                    String csrf = "";
                    Matcher cm = Pattern.compile("sb_csrf_session=([^;,\\s]+)").matcher(cookie);
                    if (cm.find()) csrf = cm.group(1);
                    if (csrf.isEmpty()) {
                        Matcher hm = Pattern.compile("sb_csrf_session[\"']?\\s*[:=]\\s*[\"']([^\"']+)[\"']").matcher(html);
                        if (hm.find()) csrf = hm.group(1);
                    }
                    Map<String, String> postHeaders = headers(url);
                    if (!csrf.isEmpty()) {
                        params.put("sb_csrf_session", csrf);
                        postHeaders.put("X-CSRFToken", csrf);
                    }
                    postHeaders.put("X-Requested-With", "XMLHttpRequest");
                    String streamBase = workingBase.isEmpty() ? host : workingBase;
                    String body = OkHttp.post(streamBase + "/api/videos/stream", params, postHeaders).getBody();
                    if (body != null && !body.isEmpty()) {
                        collectJsonPlays(plays, JsonParser.parseString(body), "");
                        if (plays.isEmpty()) {
                            Matcher m = Pattern.compile(
                                    "https?://[^\"'\\\\\\s]+\\.(?:m3u8|mp4)(?:\\?[^\"'\\\\\\s]*)?")
                                    .matcher(body.replace("\\/", "/"));
                            while (m.find() && plays.size() < 6) {
                                String u = m.group();
                                putPlay(plays, u.contains(".m3u8") ? "HLS" : "MP4", u);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
            }
        }

        // 4) 全页 m3u8/mp4 正则
        if (plays.isEmpty()) {
            Matcher m = Pattern.compile("https?://[^\"'\\\\\\s]+\\.(?:m3u8|mp4)(?:\\?[^\"'\\\\\\s]*)?")
                    .matcher(html.replace("\\/", "/"));
            while (m.find() && plays.size() < 6) {
                String u = m.group();
                putPlay(plays, u.contains(".m3u8") ? "HLS" : "MP4", u);
            }
        }

        // 5) og:video
        if (plays.isEmpty()) {
            Element ogVideo = doc.selectFirst(
                    "meta[property=og:video], meta[property=og:video:url], video source");
            String src = ogVideo == null ? ""
                    : ogVideo.hasAttr("content") ? ogVideo.attr("content") : ogVideo.attr("src");
            putPlay(plays, "播放", src);
        }

        Element ogTitle = doc.selectFirst("meta[property=og:title]");
        vod.setVodName(ogTitle == null ? doc.select("h1").text()
                : ogTitle.attr("content").trim());
        Element ogImg = doc.selectFirst("meta[property=og:image]");
        vod.setVodPic(ogImg == null ? "" : abs(ogImg.attr("content")));

        StringBuilder playUrl = new StringBuilder();
        for (Map.Entry<String, String> e : plays.entrySet()) {
            if (playUrl.length() > 0) playUrl.append("#");
            playUrl.append(e.getKey()).append("$").append(e.getValue());
        }
        vod.setVodPlayFrom("SPANKBANG");
        vod.setVodPlayUrl(playUrl.toString());
        return Result.string(vod);
    }

    @Override
    public String playerContent(String flag, String id, List<String> vipFlags) throws Exception {
        String referer = lastDetailUrl.isEmpty() ? host + "/" : lastDetailUrl;
        return Result.get().parse(0).url(abs(id)).header(headers(referer)).string();
    }
}
