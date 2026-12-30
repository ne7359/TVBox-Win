"""TVBox Spider calls in Pyodide. HTTP is provided by the application, not by sockets."""
import base64
import html as _html
import inspect
import json
import re
import sys
import traceback
import types
from html.parser import HTMLParser
from urllib.parse import quote, unquote, urlencode, urlsplit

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

class _Urllib3Response:
    """urllib3 响应面：data/status/headers/read，底层仍走受限桥接层。"""

    def __init__(self, response):
        self._response = response
        self.data = response.content
        self.status = response.status_code
        self.headers = response.headers
        self.url = response.url
        self.reason = response.reason
        self._pos = 0

    def read(self, amt=None, decode_content=None, cache_content=False):
        if amt is None:
            chunk = self.data[self._pos:]
            self._pos = len(self.data)
        else:
            chunk = self.data[self._pos:self._pos + amt]
            self._pos += len(chunk)
        return chunk

    def stream(self, amt=8192, decode_content=None):
        while self._pos < len(self.data):
            yield self.read(amt)

    def getheaders(self):
        return dict(self.headers)

    def getheader(self, name, default=None):
        return self.headers.get(name, default)

    def release_conn(self):
        pass

    def close(self):
        pass

    def drain_conn(self):
        self._pos = len(self.data)


class _Retry:
    def __init__(self, total=3, connect=None, read=None, redirect=None, status=None,
                 backoff_factor=0, status_forcelist=None, **kwargs):
        self.total = total
        self.connect = connect
        self.read = read
        self.redirect = redirect
        self.status = status
        self.backoff_factor = backoff_factor
        self.status_forcelist = status_forcelist or ()
        for key, value in kwargs.items():
            setattr(self, key, value)

    @classmethod
    def from_float(cls, retries, redirect=True, default=None):
        return cls(total=retries)

    def increment(self, *args, **kwargs):
        return self

    def is_exhausted(self):
        return False

    def get_backoff_time(self):
        return 0

    def sleep(self, response=None):
        pass


class _Timeout:
    def __init__(self, connect=None, read=None, total=None, **kwargs):
        self.connect_timeout = connect
        self.read_timeout = read
        self.total = total

    @classmethod
    def from_float(cls, timeout):
        return cls(total=timeout)


def _parse_url(url):
    parts = urlsplit(str(url))
    return types.SimpleNamespace(
        scheme=parts.scheme or None, auth=None,
        host=parts.hostname, port=parts.port,
        path=parts.path or '/', query=parts.query or None,
        fragment=parts.fragment or None, url=str(url))


def _make_headers(basic_auth=None, keep_alive=None, accept_encoding=False,
                  user_agent=None, proxy_basic_auth=None, **kwargs):
    headers = {}
    if user_agent:
        headers['user-agent'] = user_agent
    if accept_encoding:
        headers['accept-encoding'] = 'gzip,deflate'
    if basic_auth:
        headers['authorization'] = 'Basic ' + base64.b64encode(
            str(basic_auth).encode()).decode()
    return headers


class _PoolManager:
    """PoolManager/ProxyManager 垫片：忽略代理与连接池，请求走桥接层。"""

    def __init__(self, num_pools=10, headers=None, proxy_url=None, **kwargs):
        self.headers = dict(headers or {})
        self.proxy_url = proxy_url

    def request(self, method, url, fields=None, headers=None, body=None, **kwargs):
        merged = dict(self.headers)
        merged.update(headers or {})
        timeout = kwargs.get('timeout')
        if isinstance(timeout, _Timeout):
            timeout = timeout.total or timeout.read_timeout or timeout.connect_timeout
        data = body
        params = None
        if fields:
            if str(method).upper() in ('GET', 'HEAD', 'DELETE'):
                params = fields
            elif data is None:
                data = fields
        return _Urllib3Response(request(
            method, url, params=params, data=data, headers=merged,
            timeout=timeout or 10))

    urlopen = request

    def request_encode_url(self, method, url, fields=None, **kwargs):
        return self.request(method, url, fields=fields, **kwargs)

    def request_encode_body(self, method, url, fields=None, **kwargs):
        return self.request(method, url, fields=fields, **kwargs)

    def connection_from_url(self, url, **kwargs):
        return _ConnectionPool.from_url(url)

    def connection_from_host(self, host, port=None, scheme='http', **kwargs):
        return _ConnectionPool(host, port, scheme=scheme)

    def clear(self):
        pass

    def close(self):
        pass


class _ProxyManager(_PoolManager):
    def __init__(self, proxy_url, num_pools=10, headers=None, **kwargs):
        super().__init__(num_pools, headers, proxy_url=proxy_url, **kwargs)


class _ConnectionPool(_PoolManager):
    def __init__(self, host, port=None, scheme='http', **kwargs):
        super().__init__(headers=kwargs.get('headers'))
        self.host = host
        self.port = port
        self.scheme = scheme

    @classmethod
    def from_url(cls, url, **kwargs):
        parts = urlsplit(str(url))
        return cls(parts.hostname, parts.port, scheme=parts.scheme or 'http', **kwargs)

    def request(self, method, url, **kwargs):
        if url.startswith('/'):
            authority = self.host + (':%d' % self.port if self.port else '')
            url = '%s://%s%s' % (self.scheme, authority, url)
        return super().request(method, url, **kwargs)

    urlopen = request


def _module(name, **attrs):
    module = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(module, key, value)
    return module


class _HTTPWarning(Warning):
    pass


class _Urllib3HTTPError(Exception):
    pass


class _PoolError(_Urllib3HTTPError):
    pass


class _MaxRetryError(_PoolError):
    pass


class _NewConnectionError(_PoolError):
    pass


class _ConnectTimeoutError(_PoolError, Timeout):
    pass


class _ReadTimeoutError(_PoolError, Timeout):
    pass


class _SSLError(_PoolError):
    pass


class _ProxyError(_PoolError):
    pass


urllib3_exceptions = _module(
    'urllib3.exceptions',
    InsecureRequestWarning=_HTTPWarning, HTTPWarning=_HTTPWarning,
    HTTPError=_Urllib3HTTPError, PoolError=_PoolError,
    MaxRetryError=_MaxRetryError, NewConnectionError=_NewConnectionError,
    ConnectTimeoutError=_ConnectTimeoutError, ReadTimeoutError=_ReadTimeoutError,
    TimeoutError=_ReadTimeoutError, SSLError=_SSLError, ProxyError=_ProxyError,
    HostChangedError=_PoolError, ClosedPoolError=_PoolError,
    EmptyPoolError=_PoolError, LocationParseError=ValueError,
    LocationValueError=ValueError, URLSchemeUnknown=ValueError,
    ResponseError=_Urllib3HTTPError, RetryError=_Urllib3HTTPError,
    InvalidHeader=ValueError, HeaderParsingError=ValueError,
    DecodeError=_Urllib3HTTPError, ProtocolError=_PoolError,
    SecurityWarning=_HTTPWarning, DependencyWarning=_HTTPWarning)
urllib3_retry = _module('urllib3.util.retry', Retry=_Retry)
urllib3_timeout = _module('urllib3.util.timeout', Timeout=_Timeout)
urllib3_url = _module('urllib3.util.url', parse_url=_parse_url)
urllib3_request_util = _module(
    'urllib3.util.request', make_headers=_make_headers, SKIPPED_HEADER='SKIPPED_HEADER')
urllib3_util = _module(
    'urllib3.util', Retry=_Retry, Timeout=_Timeout, parse_url=_parse_url,
    make_headers=_make_headers, SKIPPED_HEADER='SKIPPED_HEADER',
    retry=urllib3_retry, timeout=urllib3_timeout, url=urllib3_url,
    request=urllib3_request_util)
urllib3_fields = _module('urllib3.fields', RequestField=object)
urllib3_filepost = _module(
    'urllib3.filepost',
    encode_multipart_formdata=lambda fields, boundary=None: (b'', 'multipart/form-data'))
urllib3_poolmanager = _module(
    'urllib3.poolmanager', PoolManager=_PoolManager, ProxyManager=_ProxyManager,
    connection_from_url=lambda url, **kw: _ConnectionPool.from_url(url, **kw))
urllib3_connectionpool = _module(
    'urllib3.connectionpool', HTTPConnectionPool=_ConnectionPool,
    HTTPSConnectionPool=_ConnectionPool, connection_from_url=urllib3_poolmanager.connection_from_url)
urllib3_pyopenssl = _module(
    'urllib3.contrib.pyopenssl',
    inject_into_urllib3=lambda: None, extract_from_urllib3=lambda: None)
urllib3_contrib = _module('urllib3.contrib', pyopenssl=urllib3_pyopenssl)
urllib3 = _module(
    'urllib3', __version__='2.0-qtm-shim',
    disable_warnings=lambda *a, **kw: None,
    enable_warnings=lambda *a, **kw: None,
    PoolManager=_PoolManager, ProxyManager=_ProxyManager,
    HTTPConnectionPool=_ConnectionPool, HTTPSConnectionPool=_ConnectionPool,
    HTTPResponse=_Urllib3Response,
    connection_from_url=urllib3_poolmanager.connection_from_url,
    exceptions=urllib3_exceptions, util=urllib3_util, fields=urllib3_fields,
    filepost=urllib3_filepost, poolmanager=urllib3_poolmanager,
    connectionpool=urllib3_connectionpool, contrib=urllib3_contrib)
packages = types.ModuleType('requests.packages')
packages.urllib3 = urllib3
requests.packages = packages
_urllib3_modules = {
    'urllib3': urllib3,
    'urllib3.exceptions': urllib3_exceptions,
    'urllib3.util': urllib3_util,
    'urllib3.util.retry': urllib3_retry,
    'urllib3.util.timeout': urllib3_timeout,
    'urllib3.util.url': urllib3_url,
    'urllib3.util.request': urllib3_request_util,
    'urllib3.fields': urllib3_fields,
    'urllib3.filepost': urllib3_filepost,
    'urllib3.poolmanager': urllib3_poolmanager,
    'urllib3.connectionpool': urllib3_connectionpool,
    'urllib3.contrib': urllib3_contrib,
    'urllib3.contrib.pyopenssl': urllib3_pyopenssl,
}
sys.modules.update({
    'requests': requests,
    'requests.exceptions': exceptions,
    'requests.utils': utils,
    'requests.packages': packages,
    **_urllib3_modules,
    **{'requests.packages.' + name: module for name, module in _urllib3_modules.items()},
})


class NavigableString(str):
    """bs4 文本节点：字符串本身，带 parent/兄弟导航。"""

    def __new__(cls, value=''):
        return str.__new__(cls, value)

    def __init__(self, value=''):
        self.parent = None

    @property
    def name(self):
        return None

    @property
    def next_sibling(self):
        return _sibling(self, 1)

    @property
    def previous_sibling(self):
        return _sibling(self, -1)

    @property
    def parents(self):
        node = self.parent
        while node is not None:
            yield node
            node = node.parent

    def get_text(self, separator='', strip=False):
        return str(self).strip() if strip else str(self)

    @property
    def text(self):
        return str(self)


class Comment(NavigableString):
    pass


class CData(NavigableString):
    pass


def _sibling(node, step):
    parent = getattr(node, 'parent', None)
    if parent is None:
        return None
    index = parent.contents.index(node) + step
    if 0 <= index < len(parent.contents):
        return parent.contents[index]
    return None


class ResultSet(list):
    pass


_VOID_TAGS = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
              'link', 'meta', 'param', 'source', 'track', 'wbr'}
_LIST_ATTRS = {'class', 'rel', 'rev', 'accept-charset', 'headers', 'accesskey'}


def _attr_value(name, value):
    if value is None:
        return ''
    if name in _LIST_ATTRS:
        return value.split()
    return value


class Tag:
    """bs4 Tag 常用子集，基于标准库 html.parser 建树，不访问网络/文件。"""

    def __init__(self, name, attrs=None, parent=None):
        self.name = str(name).lower()
        self.attrs = {}
        for key, value in (attrs or {}).items():
            self.attrs[str(key).lower()] = _attr_value(str(key).lower(), value)
        self.parent = parent
        self.contents = []

    def __getattr__(self, name):
        # soup.a / tag.div 写法：取第一个同名后代标签，找不到返回 None。
        if name.startswith('_'):
            raise AttributeError(name)
        return self.find(name)

    def __getitem__(self, key):
        return self.attrs[key.lower()]

    def __setitem__(self, key, value):
        self.attrs[key.lower()] = value

    def __delitem__(self, key):
        del self.attrs[key.lower()]

    def __contains__(self, key):
        return key.lower() in self.attrs

    def __iter__(self):
        return iter(self.contents)

    def __len__(self):
        return len(self.contents)

    def __bool__(self):
        return True

    def get(self, key, default=None):
        return self.attrs.get(key.lower(), default)

    def has_attr(self, key):
        return key.lower() in self.attrs

    @property
    def children(self):
        return iter(list(self.contents))

    @property
    def descendants(self):
        for child in self.contents:
            yield child
            if isinstance(child, Tag):
                yield from child.descendants

    @property
    def parents(self):
        node = self.parent
        while node is not None:
            yield node
            node = node.parent

    @property
    def next_sibling(self):
        return _sibling(self, 1)

    @property
    def previous_sibling(self):
        return _sibling(self, -1)

    @property
    def next_siblings(self):
        node = self.next_sibling
        while node is not None:
            yield node
            node = _sibling(node, 1)

    @property
    def previous_siblings(self):
        node = self.previous_sibling
        while node is not None:
            yield node
            node = _sibling(node, -1)

    @property
    def strings(self):
        for node in self.descendants:
            if isinstance(node, NavigableString) and not isinstance(node, Comment):
                yield node

    @property
    def stripped_strings(self):
        for text in self.strings:
            stripped = str(text).strip()
            if stripped:
                yield stripped

    def get_text(self, separator='', strip=False, types=(NavigableString,)):
        parts = [str(node) for node in self.descendants
                 if isinstance(node, types) and not isinstance(node, Comment)]
        if strip:
            parts = [part.strip() for part in parts if part.strip()]
        return separator.join(parts)

    @property
    def text(self):
        return self.get_text()

    @property
    def string(self):
        if len(self.contents) == 1:
            only = self.contents[0]
            if isinstance(only, NavigableString):
                return only
            if isinstance(only, Tag):
                return only.string
        return None

    def append(self, node):
        if isinstance(node, str) and not isinstance(node, NavigableString):
            node = NavigableString(node)
        node.parent = self
        self.contents.append(node)
        return node

    def extend(self, nodes):
        for node in nodes:
            self.append(node)

    def extract(self):
        if self.parent is not None:
            self.parent.contents.remove(self)
            self.parent = None
        return self

    def decompose(self):
        self.extract()
        self.contents = []

    def clear(self):
        self.contents = []

    def find_all(self, name=None, attrs=None, recursive=True, string=None,
                 limit=None, **kwargs):
        if isinstance(name, dict) and attrs is None:
            name, attrs = None, name
        attrs = dict(attrs or {})
        text = kwargs.pop('text', None)
        if text is not None and string is None:
            string = text
        for key, value in kwargs.items():
            attrs['class' if key == 'class_' else key.rstrip('_')] = value
        if recursive:
            candidates = [node for node in self.descendants if isinstance(node, Tag)]
        else:
            candidates = [node for node in self.contents if isinstance(node, Tag)]
        if string is not None and name is None and not attrs:
            pool = self.descendants if recursive else iter(self.contents)
            result = ResultSet(node for node in pool
                               if isinstance(node, NavigableString)
                               and _match_value(str(node), string))
            return result[:limit] if limit else result
        result = ResultSet()
        for tag in candidates:
            if not _match_name(tag, name):
                continue
            if not all(_match_attr(tag, key, value) for key, value in attrs.items()):
                continue
            if string is not None and not _match_value(tag.get_text(), string):
                continue
            result.append(tag)
            if limit and len(result) >= limit:
                break
        return result

    findAll = find_all
    find_children = lambda self, *a, **kw: self.find_all(*a, recursive=False, **kw)

    def find(self, name=None, attrs=None, recursive=True, string=None, **kwargs):
        found = self.find_all(name, attrs, recursive=recursive, string=string,
                              limit=1, **kwargs)
        return found[0] if found else None

    def find_parent(self, name=None, attrs=None, **kwargs):
        found = self.find_parents(name, attrs, limit=1, **kwargs)
        return found[0] if found else None

    def find_parents(self, name=None, attrs=None, limit=None, **kwargs):
        if isinstance(name, dict) and attrs is None:
            name, attrs = None, name
        attrs = dict(attrs or {})
        for key, value in kwargs.items():
            attrs['class' if key == 'class_' else key.rstrip('_')] = value
        result = ResultSet()
        for node in self.parents:
            if node.name == '[document]':
                continue
            if _match_name(node, name) and all(
                    _match_attr(node, key, value) for key, value in attrs.items()):
                result.append(node)
                if limit and len(result) >= limit:
                    break
        return result

    def _siblings(self, step, name, attrs, limit, kwargs):
        if isinstance(name, dict) and attrs is None:
            name, attrs = None, name
        attrs = dict(attrs or {})
        for key, value in kwargs.items():
            attrs['class' if key == 'class_' else key.rstrip('_')] = value
        result = ResultSet()
        node = _sibling(self, step)
        while node is not None:
            if isinstance(node, Tag) and _match_name(node, name) and all(
                    _match_attr(node, key, value) for key, value in attrs.items()):
                result.append(node)
                if limit and len(result) >= limit:
                    break
            node = _sibling(node, step)
        return result

    def find_next_siblings(self, name=None, attrs=None, limit=None, **kwargs):
        return self._siblings(1, name, attrs, limit, kwargs)

    def find_next_sibling(self, name=None, attrs=None, **kwargs):
        found = self.find_next_siblings(name, attrs, limit=1, **kwargs)
        return found[0] if found else None

    def find_previous_siblings(self, name=None, attrs=None, limit=None, **kwargs):
        return self._siblings(-1, name, attrs, limit, kwargs)

    def find_previous_sibling(self, name=None, attrs=None, **kwargs):
        found = self.find_previous_siblings(name, attrs, limit=1, **kwargs)
        return found[0] if found else None

    def select(self, selector, limit=None, **kwargs):
        groups = [_parse_selector(group) for group in _split_groups(selector)]
        result = ResultSet()
        seen = set()
        for node in self.descendants:
            if not isinstance(node, Tag):
                continue
            if any(_match_selector(node, steps) for steps in groups):
                if id(node) not in seen:
                    seen.add(id(node))
                    result.append(node)
                    if limit and len(result) >= limit:
                        break
        return result

    def select_one(self, selector, **kwargs):
        found = self.select(selector, limit=1, **kwargs)
        return found[0] if found else None

    def decode_contents(self):
        return ''.join(_serialize(node) for node in self.contents)

    def encode_contents(self, encoding='utf-8'):
        return self.decode_contents().encode(encoding, 'replace')

    def prettify(self, encoding=None):
        text = _serialize(self)
        return text.encode(encoding, 'replace') if encoding else text

    def encode(self, encoding='utf-8'):
        return _serialize(self).encode(encoding, 'replace')

    def __str__(self):
        return _serialize(self)

    def __repr__(self):
        return _serialize(self)


def _serialize(node):
    if isinstance(node, Comment):
        return '<!--%s-->' % node
    if isinstance(node, NavigableString):
        if node.parent is not None and node.parent.name in ('script', 'style'):
            return str(node)
        return _html.escape(str(node), quote=False)
    if node.name == '[document]':
        return ''.join(_serialize(child) for child in node.contents)
    attrs = ''
    for key, value in node.attrs.items():
        if isinstance(value, list):
            value = ' '.join(value)
        attrs += ' %s="%s"' % (key, _html.escape(str(value), quote=True))
    if node.name in _VOID_TAGS:
        return '<%s%s/>' % (node.name, attrs)
    inner = ''.join(_serialize(child) for child in node.contents)
    return '<%s%s>%s</%s>' % (node.name, attrs, inner, node.name)


def _match_value(actual, expected):
    if expected is None or expected is True:
        return True
    if callable(expected):
        return bool(expected(actual))
    if hasattr(expected, 'search'):
        return bool(expected.search(actual))
    if isinstance(expected, (list, tuple, set)):
        return any(_match_value(actual, item) for item in expected)
    return actual == str(expected)


def _match_name(tag, name):
    if name is None or name is True:
        return True
    if callable(name):
        return bool(name(tag))
    if hasattr(name, 'search'):
        return bool(name.search(tag.name))
    if isinstance(name, (list, tuple, set)):
        return any(_match_name(tag, item) for item in name)
    return tag.name == str(name).lower()


def _match_attr(tag, key, expected):
    key = key.lower()
    if key not in tag.attrs:
        return expected is None
    actual = tag.attrs[key]
    if isinstance(actual, list):
        joined = ' '.join(actual)
        if isinstance(expected, str) and expected in actual:
            return True
        return _match_value(joined, expected)
    return _match_value(str(actual), expected)


def _split_groups(selector):
    groups, depth, quote_char, current = [], 0, None, ''
    for char in str(selector):
        if quote_char:
            current += char
            if char == quote_char:
                quote_char = None
        elif char in '"\'':
            quote_char = char
            current += char
        elif char in '[(':
            depth += 1
            current += char
        elif char in '])':
            depth -= 1
            current += char
        elif char == ',' and depth == 0:
            groups.append(current.strip())
            current = ''
        else:
            current += char
    if current.strip():
        groups.append(current.strip())
    if not groups:
        raise ValueError('空的 CSS 选择器')
    return groups


def _parse_selector(group):
    """解析为 [(combinator, compound), ...]，combinator 指与前一段的关系。"""
    tokens, depth, quote_char, current = [], 0, None, ''
    index = 0
    text = group.strip()
    while index < len(text):
        char = text[index]
        if quote_char:
            current += char
            if char == quote_char:
                quote_char = None
        elif char in '"\'':
            quote_char = char
            current += char
        elif char in '[(':
            depth += 1
            current += char
        elif char in '])':
            depth -= 1
            current += char
        elif depth == 0 and char in '>+~':
            if current.strip():
                tokens.append(current.strip())
            tokens.append(char)
            current = ''
        elif depth == 0 and char.isspace():
            if current.strip():
                tokens.append(current.strip())
                current = ''
            # 空格后若紧跟 >+~ 由下一轮处理，否则是后代组合符。
            rest = text[index:].lstrip()
            if rest and rest[0] not in '>+~' and tokens and tokens[-1] not in (' ', '>', '+', '~'):
                tokens.append(' ')
        else:
            current += char
        index += 1
    if current.strip():
        tokens.append(current.strip())
    steps, combinator = [], None
    for token in tokens:
        if token in (' ', '>', '+', '~'):
            combinator = token
        else:
            steps.append((combinator, _parse_compound(token)))
            combinator = ' '
    if not steps:
        raise ValueError('空的 CSS 选择器')
    return steps


def _parse_compound(text):
    compound = {'tag': None, 'id': None, 'classes': [], 'attrs': [], 'pseudos': []}
    pos = 0
    match = re.match(r'\*|[a-zA-Z][\w-]*', text)
    if match:
        compound['tag'] = match.group(0).lower()
        pos = match.end()
    while pos < len(text):
        char = text[pos]
        if char in '#.':
            match = re.match(r'[\w-]+', text[pos + 1:])
            if not match:
                raise NotImplementedError('不支持的 CSS 选择器 %s' % text)
            if char == '#':
                compound['id'] = match.group(0)
            else:
                compound['classes'].append(match.group(0))
            pos += 1 + match.end()
        elif char == '[':
            end = text.find(']', pos)
            if end < 0:
                raise NotImplementedError('不支持的 CSS 选择器 %s' % text)
            inner = text[pos + 1:end].strip()
            match = re.match(
                r'^([\w-]+)\s*(?:([~|^$*!]?=)\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s\]]+))\s*[isIS]?)?$',
                inner)
            if not match:
                raise NotImplementedError('不支持的 CSS 选择器 [%s]' % inner)
            value = match.group(3)
            if value is None:
                value = match.group(4) if match.group(4) is not None else match.group(5)
            compound['attrs'].append((match.group(1).lower(), match.group(2), value))
            pos = end + 1
        elif char == ':':
            match = re.match(r':([\w-]+)(?:\(([^)]*)\))?', text[pos:])
            if not match:
                raise NotImplementedError('不支持的 CSS 选择器 %s' % text)
            compound['pseudos'].append((match.group(1).lower(), match.group(2)))
            pos += match.end()
        else:
            raise NotImplementedError('不支持的 CSS 选择器 %s' % text)
    return compound


def _element_siblings(tag):
    if tag.parent is None:
        return [tag]
    return [node for node in tag.parent.contents if isinstance(node, Tag)]


def _nth_matches(position, expr):
    expr = str(expr or '').strip().lower().replace(' ', '')
    if expr == 'odd':
        return position % 2 == 1
    if expr == 'even':
        return position % 2 == 0
    match = re.match(r'^([+-]?\d*)n([+-]\d+)?$', expr)
    if match:
        coef = match.group(1)
        a = 1 if coef in ('', '+') else -1 if coef == '-' else int(coef)
        b = int(match.group(2)) if match.group(2) else 0
        if a == 0:
            return position == b
        diff = position - b
        return diff % a == 0 and diff // a >= 0
    try:
        return position == int(expr)
    except ValueError:
        raise NotImplementedError('不支持的 CSS 选择器 :nth(%s)' % expr)


def _match_pseudo(tag, name, arg):
    siblings = _element_siblings(tag)
    same = [node for node in siblings if node.name == tag.name]
    if name == 'first-child':
        return siblings[0] is tag
    if name == 'last-child':
        return siblings[-1] is tag
    if name == 'only-child':
        return len(siblings) == 1
    if name == 'first-of-type':
        return same[0] is tag
    if name == 'last-of-type':
        return same[-1] is tag
    if name == 'only-of-type':
        return len(same) == 1
    if name == 'nth-child':
        return _nth_matches(siblings.index(tag) + 1, arg)
    if name == 'nth-of-type':
        return _nth_matches(same.index(tag) + 1, arg)
    if name == 'nth-last-child':
        return _nth_matches(len(siblings) - siblings.index(tag), arg)
    if name == 'nth-last-of-type':
        return _nth_matches(len(same) - same.index(tag), arg)
    if name == 'empty':
        return not tag.contents
    if name == 'root':
        return tag.parent is not None and tag.parent.name == '[document]'
    if name == 'not':
        return not _match_compound(tag, _parse_compound(str(arg or '').strip()))
    if name == 'contains':
        return str(arg or '').strip('\'"') in tag.get_text()
    raise NotImplementedError('不支持的 CSS 选择器 :%s' % name)


def _match_compound(tag, compound):
    if compound['tag'] and compound['tag'] != '*' and tag.name != compound['tag']:
        return False
    if compound['id'] is not None and tag.attrs.get('id') != compound['id']:
        return False
    classes = tag.attrs.get('class') or []
    if any(name not in classes for name in compound['classes']):
        return False
    for key, operator, value in compound['attrs']:
        if key not in tag.attrs:
            return False
        if operator is None:
            continue
        actual = tag.attrs[key]
        actual = ' '.join(actual) if isinstance(actual, list) else str(actual)
        if operator == '=' and actual != value:
            return False
        if operator == '!=' and actual == value:
            return False
        if operator == '*=' and value not in actual:
            return False
        if operator == '^=' and not actual.startswith(value):
            return False
        if operator == '$=' and not actual.endswith(value):
            return False
        if operator == '~=' and value not in actual.split():
            return False
        if operator == '|=' and actual != value and not actual.startswith(value + '-'):
            return False
    return all(_match_pseudo(tag, name, arg) for name, arg in compound['pseudos'])


def _match_selector(tag, steps):
    combinator, compound = steps[-1]
    if not _match_compound(tag, compound):
        return False
    if len(steps) == 1:
        return True
    rest = steps[:-1]
    if combinator == '>':
        parent = tag.parent
        return isinstance(parent, Tag) and parent.name != '[document]' \
            and _match_selector(parent, rest)
    if combinator == '+':
        node = _sibling(tag, -1)
        while node is not None and not isinstance(node, Tag):
            node = _sibling(node, -1)
        return node is not None and _match_selector(node, rest)
    if combinator == '~':
        node = _sibling(tag, -1)
        while node is not None:
            if isinstance(node, Tag) and _match_selector(node, rest):
                return True
            node = _sibling(node, -1)
        return False
    parent = tag.parent
    while isinstance(parent, Tag) and parent.name != '[document]':
        if _match_selector(parent, rest):
            return True
        parent = parent.parent
    return False


_IMPLIED_CLOSE = {
    'li': {'li'}, 'p': {'p'}, 'dt': {'dt', 'dd'}, 'dd': {'dt', 'dd'},
    'option': {'option'}, 'tr': {'tr', 'td', 'th'}, 'td': {'td', 'th'},
    'th': {'td', 'th'}, 'thead': {'tbody', 'tfoot'}, 'tbody': {'tbody', 'tfoot'},
}


class _TreeBuilder(HTMLParser):
    def __init__(self, root):
        super().__init__(convert_charrefs=True)
        self.stack = [root]

    def _append(self, node):
        node.parent = self.stack[-1]
        self.stack[-1].contents.append(node)

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        closes = _IMPLIED_CLOSE.get(tag)
        if closes:
            while len(self.stack) > 1 and self.stack[-1].name in closes:
                self.stack.pop()
        node = Tag(tag, dict(attrs))
        self._append(node)
        if tag not in _VOID_TAGS:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self._append(Tag(tag.lower(), dict(attrs)))

    def handle_endtag(self, tag):
        tag = tag.lower()
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].name == tag:
                del self.stack[index:]
                return

    def handle_data(self, data):
        if data:
            self._append(NavigableString(data))

    def handle_comment(self, data):
        self._append(Comment(data))


class FeatureNotFound(Exception):
    pass


class SoupStrainer:
    def __init__(self, name=None, attrs=None, **kwargs):
        self.name = name
        self.attrs = attrs or kwargs


class BeautifulSoup(Tag):
    """bs4.BeautifulSoup 垫片：解析器名（html.parser/lxml/html5lib）一律
    用标准库 html.parser 建树，覆盖 TVBox py 蜘蛛常见查找写法。"""

    def __init__(self, markup='', features=None, builder=None, parse_only=None,
                 from_encoding=None, exclude_encodings=None, element_classes=None,
                 **kwargs):
        super().__init__('[document]')
        if markup is None:
            markup = ''
        if hasattr(markup, 'read'):
            markup = markup.read()
        if isinstance(markup, bytes):
            markup = markup.decode(from_encoding or 'utf-8', 'replace')
        self.original_encoding = from_encoding or 'utf-8'
        builder = _TreeBuilder(self)
        builder.feed(str(markup))
        builder.close()

    @property
    def title(self):
        return self.find('title')

    def new_tag(self, name, **attrs):
        return Tag(name, attrs)


class UnicodeDammit:
    def __init__(self, markup, override_encodings=None):
        if isinstance(markup, bytes):
            self.unicode_markup = markup.decode('utf-8', 'replace')
        else:
            self.unicode_markup = str(markup or '')
        self.original_encoding = 'utf-8'


bs4_element = _module(
    'bs4.element', Tag=Tag, NavigableString=NavigableString, Comment=Comment,
    CData=CData, ResultSet=ResultSet, SoupStrainer=SoupStrainer)
bs4_dammit = _module('bs4.dammit', UnicodeDammit=UnicodeDammit)
bs4 = _module(
    'bs4', __version__='4.12-qtm-shim', BeautifulSoup=BeautifulSoup, Tag=Tag,
    NavigableString=NavigableString, Comment=Comment, CData=CData,
    ResultSet=ResultSet, SoupStrainer=SoupStrainer, FeatureNotFound=FeatureNotFound,
    element=bs4_element, dammit=bs4_dammit)
sys.modules.update({'bs4': bs4, 'bs4.element': bs4_element, 'bs4.dammit': bs4_dammit})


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
    if isinstance(e, NotImplementedError) and str(e):
        # 选择器文本来自规则本身，回显便于定位不支持的写法。
        detail += '：' + str(e)[:80]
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
        line = None
        for frame in traceback.extract_tb(e.__traceback__):
            if frame.filename == '<subscription>':
                line = frame.lineno
        detail = 'Python 规则缺少依赖 ' + (name if name.isidentifier() else '')
        if line:
            detail += '，规则第 %d 行' % line
        return json.dumps({'error': detail}, ensure_ascii=False)
    except Exception as e:
        return json.dumps({'error': _error_detail(e)}, ensure_ascii=False)
