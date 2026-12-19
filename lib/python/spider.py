"""TVBox Spider calls in Pyodide. HTTP is provided by the application, not by sockets."""
import base64
import inspect
import json
import re
import sys
import types
from urllib.parse import urlencode

import tvbox_http


class Response:
    def __init__(self, data):
        self.status_code = data['status']
        self.headers = data.get('headers', {})
        self.url = data['url']
        self.content = base64.b64decode(data['body'])
        self.encoding = 'utf-8'
        self.ok = 200 <= self.status_code < 400

    @property
    def text(self):
        return self.content.decode(self.encoding or 'utf-8', 'replace')

    def json(self, **kwargs):
        return json.loads(self.text, **kwargs)

    def raise_for_status(self):
        if not self.ok:
            raise OSError('HTTP %d' % self.status_code)


def request(method, url, params=None, data=None, headers=None, timeout=10, **kwargs):
    headers = dict(headers or {})
    if params:
        url += ('&' if '?' in url else '?') + urlencode(params, doseq=True)
    if kwargs.get('json') is not None:
        data = json.dumps(kwargs['json'])
        headers.setdefault('Content-Type', 'application/json')
    elif isinstance(data, (dict, list, tuple)):
        data = urlencode(data, doseq=True)
        headers.setdefault('Content-Type', 'application/x-www-form-urlencoded')
    if isinstance(data, bytes):
        data = data.decode('utf-8')
    reply = json.loads(tvbox_http.send(json.dumps(dict(
        method=method, url=url, body=data, headers=headers, timeout=timeout
    ))))
    if 'error' in reply:
        raise OSError(reply['error'])
    return Response(reply)


requests = types.ModuleType('requests')
requests.request = request
requests.get = lambda url, params=None, **kw: request('GET', url, params=params, **kw)
requests.post = lambda url, data=None, json=None, **kw: request('POST', url, data=data, json=json, **kw)
requests.RequestException = OSError
sys.modules['requests'] = requests


class BaseSpider:
    fetch = staticmethod(requests.get)
    post = staticmethod(requests.post)

    def init(self, extend=''):
        pass


base = types.ModuleType('base')
base.spider = types.ModuleType('base.spider')
base.spider.Spider = BaseSpider
sys.modules.update({'base': base, 'base.spider': base.spider})
_spider = None


def _tvbox_call(raw):
    global _spider
    try:
        msg = json.loads(raw)
        if 'source' in msg:
            scope = {'__name__': 'tvbox_rule'}
            exec(compile(msg['source'], '<subscription>', 'exec'), scope)
            _spider = scope['Spider']()
            _spider.init(msg['extend'])
            return '{}'
        method = getattr(_spider, msg['method'], None)
        if not callable(method):
            return json.dumps({'error': 'Python 规则未实现该操作'})
        args = msg['args']
        if msg['method'] == 'searchContent' and len(inspect.signature(method).parameters) == 2:
            args = args[:2]
        result = method(*args)
        if isinstance(result, str):
            result = json.loads(result)
        if isinstance(result, list):
            result = {'list': result}
        return json.dumps(result or {}, ensure_ascii=False)
    except ModuleNotFoundError as e:
        name = str(e.name or '').split('.')[0]
        return json.dumps({'error': 'Python 规则缺少依赖 ' + (name if name.isidentifier() else '')})
    except Exception as e:
        return json.dumps({'error': 'Python 规则执行失败（' + type(e).__name__ + '）'})
