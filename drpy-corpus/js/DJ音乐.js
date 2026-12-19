/*
@header({
  searchable: 2,
  filterable: 0,
  quickSearch: 0,
  title: 'DJ音乐',
  '类型': '音乐',
  lang: 'ds'
})
*/

var rule = {
    title: 'DJ音乐',
    host: 'https://www.djuu.com',
    homeUrl: 'https://www.djuu.com/djlist/1_1.html',
    url: '/djlist/fyclass_fypage.html',
    searchUrl: '/search?musicname=**&page=fypage',
    searchable: 2,
    quickSearch: 0,
    filterable: 0,
    headers: {
        'User-Agent': 'PC_UA',
        'Referer': 'https://www.djuu.com/'
    },
    class_name: '迪高串烧&慢摇串烧&慢歌串烧&中文Remix&外文Remix&HOUSE&霓虹风格&Mashup&中文DISCO&外文DISCO',
    class_url: '1&2&3&4&5&6&7&8&9&10',
    play_parse: true,
    limit: 10,

    一级: async function () {
        let html = await request(this.input, { headers: this.headers });
        let list = [];
        let parts = String(html).split('<tr class="sbg">').slice(1);
        for (let part of parts) {
            let m = part.match(/<a href="\/play\/(\d+)\.html"[^>]*title="([^"]*)"/);
            if (!m) continue;
            let name = String(m[2]).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
            let pic = (part.match(/<img[^>]+src="([^"]+)"/) || [])[1] || '';
            let dates = [];
            let re = /class="cor999"[^>]*>([\s\S]*?)<\/td>/g;
            let d;
            while ((d = re.exec(part))) dates.push(String(d[1]).replace(/<[^>]+>/g, '').trim());
            list.push({
                vod_id: 'https://www.djuu.com/play/' + m[1] + '.html',
                vod_name: name || ('DJ ' + m[1]),
                vod_pic: pic,
                vod_remarks: dates[dates.length - 1] || ''
            });
        }
        return setResult(list);
    },

    二级: async function () {
        let html = await request(this.input, { headers: this.headers });
        let idMatch = String(this.input).match(/\/play\/(\d+)\.html/);
        let id = idMatch ? idMatch[1] : String(this.input);
        let name = ((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
        let desc = ((html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '').trim();
        return {
            vod_id: id,
            vod_name: name || ('DJ ' + id),
            vod_pic: '',
            vod_content: desc,
            vod_play_from: 'DJ音乐',
            vod_play_url: '正片$' + id
        };
    },

    lazy: async function (flag, id) {
        let raw = String(id || '').trim();
        if (!raw) return { parse: 0, jx: 0, url: '' };
        let page = this.host + '/ajax/playUrl';
        let res = await axios.request({
            method: 'POST',
            url: page,
            headers: {
                'User-Agent': 'PC_UA',
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': this.host + '/play/' + raw + '.html',
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
            },
            data: 'id=' + encodeURIComponent(raw)
        });
        let data = res.data;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch (e) {}
        }
        let url = data && data.data && data.data.url;
        if (url) return { parse: 0, jx: 0, url: url };
        return { parse: 0, jx: 0, url: this.host + '/play/' + raw + '.html' };
    }
};
