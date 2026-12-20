/*
@header({
  searchable: 2,
  filterable: 0,
  quickSearch: 0,
  title: '18av',
  '类型': '影视',
  mergeList: true,
  more: {
    mergeList: 1
  },
  logo: 'https://18av.mm-cg.com/favicon.ico',
  lang: 'ds'
})
*/

var rule = {
    title: '18av',
    logo: 'https://18av.mm-cg.com/favicon.ico',
    host: 'https://18av.mm-cg.com',
    homeUrl: '/zh/',
    url: '/zh/chinese_list/all/fypage.html',
    searchUrl: '/zh/dt_search/all/**/fypage.html',
    searchable: 2,
    quickSearch: 0,
    headers: {
        'User-Agent': 'MOBILE_UA',
        "Cookie": "TSCvalue=gb;PHPSESSID=ajq75qtctf6uksr1ribe2t1h76"
    },
    timeout: 5000,
    class_name: '中文字幕',
    class_url: '1',
    play_parse: true,
    lazy: '',
    limit: 6,
    推荐: '*',
    double: false,
    一级: '.post;h3 a&&Text;img&&src;.meta&&Text;h3 a&&href',
    二级: '*',
    搜索: '*',
}
