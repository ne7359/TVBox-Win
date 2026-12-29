"""TVBox Spider calls in Pyodide. HTTP is provided by the application, not by sockets."""
import base64
import inspect
import json
import re
import sys
import traceback
import types
from urllib.parse import quote, unquote, urlencode

import tvbox_http


class CaseInsensitiveDict(dict):
    """响应头大小写不敏感读取，兼容 requests 的 headers.get('content-type') 写法。"""

    def __init__(self, data=None):
        super().__init__()
        for key, value in (data or {}).items():
            self[key] = value

    def __setitem__(self, key, value):
        super().__setitem__(str(key).lower(), value)

    def __getitem__(self, key):
        return super().__getitem__(str(key).lower())

    def __contains__(self, key):
        return super().__contains__(str(key).lower())

    def get(self, key, default=None):
        return super().get(str(key).lower(), default)


class CookieJar(dict):
    def get_dict(self):
        return dict(self)

    def set(self, name, value, **kwargs):
        self[name] = value


class Response:
    def __init__(self, data):
        self.status_code = data['status']
        self.headers = CaseInsensitiveDict(data.get('headers', {}))
        self.url = data['url']
        self.content = base64.b64decode(data['body'])
        self.encoding = 'utf-8'
        self.apparent_encoding = 'utf-8'
        self.ok = 200 <= self.status_code < 400
        self.cookies = CookieJar()
        self.history = []
        self.reason = ''
        self.is_redirect = self.status_code in (301, 302, 303, 307, 308)
        self.is_permanent_redirect = self.status_code in (301, 308)

    @property
    def text(self):
        return self.content.decode(self.encoding or 'utf-8', 'replace')

    def json(self, **kwargs):
        return json.loads(self.text, **kwargs)

    def raise_for_status(self):
        if not self.ok:
            raise HTTPError('HTTP %d' % self.status_code)

    def iter_content(self, chunk_size=8192, **kwargs):
        for i in range(0, len(self.content), chunk_size or 8192):
            yield self.content[i:i + (chunk_size or 8192)]

    def iter_lines(self, **kwargs):
        for line in self.text.splitlines():
            yield line

    def close(self):
        pass


def request(method, url, params=None, data=None, headers=None, timeout=10, **kwargs):
    headers = dict(headers or {})
    if params:
        query = params if isinstance(params, str) else urlencode(params, doseq=True)
        url += ('&' if '?' in url else '?') + query
    cookies = kwargs.get('cookies')
    if cookies:
        cookie = cookies if isinstance(cookies, str) else '; '.join(
            '%s=%s' % item for item in dict(cookies).items())
        if cookie:
            headers.setdefault('Cookie', cookie)
    if kwargs.get('json') is not None:
        data = json.dumps(kwargs['json'])
        headers.setdefault('Content-Type', 'application/json')
    elif isinstance(data, (dict, list, tuple)):
        data = urlencode(data, doseq=True)
        headers.setdefault('Content-Type', 'application/x-www-form-urlencoded')
    if isinstance(data, bytes):
        data = data.decode('utf-8', 'replace')
    # 桥接层只放行 GET/POST 且只允许规则声明的公网域名；HEAD 用 GET 等价取回。
    bridge_method = 'GET' if str(method).upper() == 'HEAD' else str(method).upper()
    reply = json.loads(tvbox_http.send(json.dumps(dict(
        method=bridge_method, url=url, body=data, headers=headers, timeout=timeout
    ))))
    if 'error' in reply:
        raise ConnectionError(reply['error'])
    return Response(reply)


class RequestException(OSError):
    pass


class ConnectionError_(RequestException):
    pass


# 名字与内置 ConnectionError 区分开，但对外按 requests 的异常层级暴露。
ConnectionError = ConnectionError_


class HTTPError(RequestException):
    pass


class Timeout(RequestException):
    pass


class ConnectTimeout(ConnectionError, Timeout):
    pass


class ReadTimeout(Timeout):
    pass


class TooManyRedirects(RequestException):
    pass


class InvalidURL(RequestException):
    pass


class Session:
    """requests.Session 兼容垫片：保存默认请求头/cookies，请求仍走受限桥接层。"""

    def __init__(self):
        self.headers = CaseInsensitiveDict({
            'User-Agent': 'Mozilla/5.0',
            'Accept-Encoding': 'gzip, deflate',
            'Accept': '*/*',
            'Connection': 'keep-alive',
        })
        self.cookies = CookieJar()
        self.params = {}
        self.auth = None
        self.verify = True
        self.proxies = {}
        self.trust_env = True
        self.max_redirects = 30

    def request(self, method, url, **kwargs):
        headers = dict(self.headers)
        headers.update(kwargs.pop('headers', None) or {})
        if self.cookies and 'cookies' not in kwargs:
            kwargs['cookies'] = dict(self.cookies)
        if self.params and 'params' not in kwargs:
            kwargs['params'] = dict(self.params)
        kwargs.pop('verify', None)
        kwargs.pop('proxies', None)
        kwargs.pop('auth', None)
        return request(method, url, headers=headers, **kwargs)

    def get(self, url, **kwargs):
        return self.request('GET', url, **kwargs)

    def post(self, url, data=None, json=None, **kwargs):
        return self.request('POST', url, data=data, json=json, **kwargs)

    def head(self, url, **kwargs):
        return self.request('HEAD', url, **kwargs)

    def put(self, url, data=None, **kwargs):
        return self.request('PUT', url, data=data, **kwargs)

    def delete(self, url, **kwargs):
        return self.request('DELETE', url, **kwargs)

    def options(self, url, **kwargs):
        return self.request('OPTIONS', url, **kwargs)

    def patch(self, url, data=None, **kwargs):
        return self.request('PATCH', url, data=data, **kwargs)

    def mount(self, prefix, adapter):
        pass

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


requests = types.ModuleType('requests')
requests.request = request
requests.get = lambda url, params=None, **kw: request('GET', url, params=params, **kw)
requests.post = lambda url, data=None, json=None, **kw: request('POST', url, data=data, json=json, **kw)
requests.head = lambda url, **kw: request('HEAD', url, **kw)
requests.put = lambda url, data=None, **kw: request('PUT', url, data=data, **kw)
requests.delete = lambda url, **kw: request('DELETE', url, **kw)
requests.options = lambda url, **kw: request('OPTIONS', url, **kw)
requests.patch = lambda url, data=None, **kw: request('PATCH', url, data=data, **kw)
requests.Session = Session
requests.Response = Response
requests.RequestException = RequestException
requests.ConnectionError = ConnectionError
requests.HTTPError = HTTPError
requests.Timeout = Timeout
requests.ConnectTimeout = ConnectTimeout
requests.ReadTimeout = ReadTimeout
requests.TooManyRedirects = TooManyRedirects
requests.InvalidURL = InvalidURL

exceptions = types.ModuleType('requests.exceptions')
for _name in ('RequestException', 'ConnectionError', 'HTTPError', 'Timeout',
              'ConnectTimeout', 'ReadTimeout', 'TooManyRedirects', 'InvalidURL'):
    setattr(exceptions, _name, globals()[_name])
requests.exceptions = exceptions

utils = types.ModuleType('requests.utils')
utils.quote = quote
utils.unquote = unquote
utils.dict_from_cookiejar = lambda jar: dict(jar)
requests.utils = utils

urllib3 = types.ModuleType('urllib3')
urllib3.disable_warnings = lambda *a, **kw: None
urllib3.exceptions = types.ModuleType('urllib3.exceptions')
urllib3.exceptions.InsecureRequestWarning = Warning
packages = types.ModuleType('requests.packages')
packages.urllib3 = urllib3
requests.packages = packages
sys.modules.update({
    'requests': requests,
    'requests.exceptions': exceptions,
    'requests.utils': utils,
    'requests.packages': packages,
    'requests.packages.urllib3': urllib3,
    'urllib3': urllib3,
    'urllib3.exceptions': urllib3.exceptions,
})


class BaseSpider:
    """TVBox Python 蜘蛛基类兼容面：常用 self.xxx 方法缺省实现。

    只提供纯本地计算与经桥接层的受限请求，不放宽沙箱边界
    （公网域名白名单、GET/POST、请求头过滤都在桥接层执行）。
    """

    def __init__(self):
        self.extend = ''

    def init(self, extend=''):
        self.extend = extend

    def getName(self):
        return ''

    def isVideoFormat(self, url):
        return bool(re.search(r'\.(?:m3u8|mp4|mkv|flv|avi|mov|wmv|mpg|mpeg|ts)(?:[?#]|$)',
                              str(url or ''), re.I))

    def manualVideoCheck(self):
        return False

    def homeContent(self, filter=False):
        return {}

    def homeVideoContent(self):
        return {}

    def categoryContent(self, tid, pg, filter=False, extend=None):
        return {}

    def detailContent(self, ids):
        return {}

    def searchContent(self, key, quick=False, pg='1'):
        return {}

    def playerContent(self, flag, id, vipFlags=None):
        return {}

    def liveContent(self, url):
        return ''

    def localProxy(self, param):
        return [404, 'text/plain', '']

    def getProxyUrl(self):
        # 桌面端没有安卓的本地代理服务，返回空串让规则走直链分支。
        return ''

    def fetch(self, url, headers=None, timeout=10, **kwargs):
        if isinstance(headers, (int, float)):
            timeout, headers = headers, None
        return request('GET', url, headers=headers, timeout=timeout, **kwargs)

    def post(self, url, data=None, headers=None, timeout=10, **kwargs):
        return request('POST', url, data=data, headers=headers, timeout=timeout, **kwargs)

    def regStr(self, reg, src, group=1):
        match = re.search(reg, src or '', re.S)
        if not match:
            return ''
        try:
            return match.group(group) or ''
        except IndexError:
            return ''


base = types.ModuleType('base')
base.spider = types.ModuleType('base.spider')
base.spider.Spider = BaseSpider
sys.modules.update({'base': base, 'base.spider': base.spider})
_spider = None


def _call_adapted(method, args):
    """按规则实际定义的参数个数裁剪实参，兼容少写参数的常见写法。"""
    try:
        params = list(inspect.signature(method).parameters.values())
    except (TypeError, ValueError):
        return method(*args)
    if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params):
        return method(*args)
    positional = [p for p in params if p.kind in (
        inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]
    return method(*args[:len(positional)])


def _error_detail(e):
    """报错带上缺失属性名与规则行号，方便定位；不回显规则源码或响应内容。"""
    line = None
    for frame in traceback.extract_tb(e.__traceback__):
        if frame.filename == '<subscription>':
            line = frame.lineno
    detail = type(e).__name__
    name = getattr(e, 'name', None)
    if isinstance(e, AttributeError) and isinstance(name, str) and name.isidentifier():
        detail += '：缺少属性 ' + name
    if line:
        detail += '，规则第 %d 行' % line
    return 'Python 规则执行失败（' + detail + '）'


def _tvbox_call(raw):
    global _spider
    try:
        msg = json.loads(raw)
        if 'source' in msg:
            scope = {'__name__': 'tvbox_rule'}
            exec(compile(msg['source'], '<subscription>', 'exec'), scope)
            cls = scope['Spider']
            if not (isinstance(cls, type) and issubclass(cls, BaseSpider)):
                # 未继承基类的规则也补上 self.fetch/post 等常用方法，用户方法优先。
                cls = type('Spider', (cls, BaseSpider), {})
            _spider = cls()
            _call_adapted(_spider.init, [msg['extend']])
            if not getattr(_spider, 'extend', ''):
                _spider.extend = msg['extend']
            return '{}'
        method = getattr(_spider, msg['method'], None)
        if not callable(method):
            return json.dumps({'error': 'Python 规则未实现该操作'})
        result = _call_adapted(method, msg['args'])
        if msg['method'] == 'homeContent' and isinstance(result, dict) and not result.get('list'):
            home_video = getattr(_spider, 'homeVideoContent', None)
            if callable(home_video) and type(_spider).homeVideoContent is not BaseSpider.homeVideoContent:
                extra = _call_adapted(home_video, [])
                if isinstance(extra, str):
                    extra = json.loads(extra)
                if isinstance(extra, dict) and extra.get('list'):
                    result = dict(result, list=extra['list'])
        if isinstance(result, str):
            result = json.loads(result)
        if isinstance(result, list):
            result = {'list': result}
        return json.dumps(result or {}, ensure_ascii=False)
    except ModuleNotFoundError as e:
        name = str(e.name or '').split('.')[0]
        return json.dumps({'error': 'Python 规则缺少依赖 ' + (name if name.isidentifier() else '')})
    except Exception as e:
        return json.dumps({'error': _error_detail(e)}, ensure_ascii=False)
