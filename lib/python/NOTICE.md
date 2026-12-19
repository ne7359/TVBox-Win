# TVBox Python 规则运行时

桌面版通过 [Pyodide 314.0.8](https://github.com/pyodide/pyodide/releases/tag/314.0.8) 在 WebAssembly 中运行 Spider 规则。Pyodide 使用 [MPL 2.0](https://www.mozilla.org/en-US/MPL/2.0/)，CPython 使用 [PSF 许可](https://docs.python.org/3/license.html)。运行时版本由 npm 锁文件固定。

随包附带 Pyodide 官方发行的 [PyCryptodome 3.23.0 WebAssembly wheel](https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pycryptodome-3.23.0-cp37-abi3-pyemscripten_2026_0_wasm32.whl)。版权和许可见 wheel 内的 `pycryptodome-3.23.0.dist-info/licenses/`，源代码见 [PyCryptodome](https://github.com/Legrandin/pycryptodome/tree/v3.23.0)。升级 Pyodide 时请同步替换 wheel，运行 `node --test tests/python.test.cjs` 校验文件名和 SHA-256。

应用不内置远程站点的 Python 脚本。规则来自用户添加的订阅，每个站点使用独立的临时会话和虚拟文件系统。
