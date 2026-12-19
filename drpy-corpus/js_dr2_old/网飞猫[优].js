/*
@header({
  searchable: 2,
  filterable: 1,
  quickSearch: 0,
  title: '网飞猫[优]',
  '类型': '影视',
  lang: 'ds'
})
*/

var rule = {
    title: '网飞猫[优]',
    host: 'https://www.ncat1.app',
    // url: '/show/fyclass-----2-fypage.html',
    url: '/show/fyclass-----2-fypage.html',
    searchUrl: '/search?k=**&page=fypage',
    searchable: 2,
    quickSearch: 0,
    filterable: 1,
    headers: {
        'User-Agent': 'MOBILE_UA',
    },
    class_parse: '#nav-swiper&&.nav-swiper-slide;a&&Text;a&&href;/(\\w+).html',
    cate_exclude: 'Netflix|今日更新|专题列表|排行榜',
    tab_order: ['超清', '蓝光', '极速蓝光'],
    tab_remove:['4K(高峰不卡)'],
    play_parse: true,
    lazy: async function (flag, id) {
        let url = String(id || '');
        let html = await request(url, { headers: rule.headers });
        let m = String(html).match(/playSource\s*=\s*\{\s*src:\s*"([^"]+)"/);
        if (m && /^https?:\/\//i.test(m[1])) {
            return { parse: 0, jx: 0, url: m[1] };
        }
        return { parse: 1, jx: 1, url: url };
    },
    limit: 20,
    推荐: '.section-box:eq(2)&&.module-box-inner&&.module-item;*;*;*;*',
    double: false,
    一级: '.module-box-inner&&.module-item;.v-item-title&&Text;img:last-of-type&&data-original;.v-item-bottom&&span&&Text;a&&href',
    二级: {
        title: '.detail-pic&&img&&alt;.detail-tags&&a&&Text',
        img: '.detail-pic&&img&&data-original',
        desc: '.detail-info-row-main:eq(-2)&&Text;.detail-tags&&a&&Text;.detail-tags&&a:eq(1)&&Text;.detail-info-row-main:eq(1)&&Text;.detail-info-row-main&&Text',
        content: '.detail-desc&&Text',
        tabs: '.source-item-label',
        lists: '.episode-list:eq(#id) a',
    },
    搜索: '.search-result-list&&a;.title:eq(1)&&Text;*;.search-result-item-header&&Text;a&&href;.desc&&Text',
    //图片替换: 'https://www.ncat1.app=>https://vres.a357899.cn',
    预处理: $js.toString(() => {
        // cdndefend：页面给出一段 40 位十六进制种子，要求寻找 i 使
        // sha1(种子 + i) 的第 n1/n1+1 字节为 0xb0/0x0b，写入 Cookie 后重试。
        let html = request(rule.host, { headers: rule.headers });
        let challenge = String(html).match(/a0_0x2a54=\['([0-9A-F]{40})'/);
        if (challenge) {
            let seed = challenge[1];
            let n1 = parseInt(seed.charAt(0), 16);
            let nonce = -1;
            for (let i = 0; i < 20000000; i++) {
                let digest = sha1(seed + i);
                if (parseInt(digest.slice(n1 * 2, n1 * 2 + 2), 16) === 0xb0 &&
                    parseInt(digest.slice((n1 + 1) * 2, (n1 + 1) * 2 + 2), 16) === 0x0b) {
                    nonce = i;
                    break;
                }
            }
            if (nonce >= 0) {
                rule.headers['Cookie'] = 'cdndefend_js_cookie=' + seed + nonce;
                html = request(rule.host, { headers: rule.headers });
            }
        }
        let scripts = pdfa(html, 'script');
        let img_script = scripts.find(it => pdfh(it, 'script&&src').includes('rdul.js'));
        if (img_script) {
            let img_url = img_script.match(/src="(.*?)"/)[1];
            //console.log(img_url);
            let img_html = request(img_url, { headers: rule.headers });
            let img_host = img_html.match(/'(.*?)'/)[1];
            log(img_host);
            rule.图片替换 = 'https://www.ncat1.app=>' + img_host;
        }
    }),

    
}
