# -*- coding: utf-8 -*-
"""
Codeboard Live Interactive Debugger (cobo_debug.py)
Provides interactive line-by-line stepping, breakpoints, and variable inspection
over Codeboard's bidirectional WebSocket connection.
"""
import sys
import os
import json
import types
import traceback
import bdb
import base64
import ast
import dis


class CoboJsonEncoder(json.JSONEncoder):
    def default(self, obj):
        try:
            import numpy as np
            if isinstance(obj, (np.integer, np.int64, np.int32, np.int16, np.int8)):
                return int(obj)
            elif isinstance(obj, (np.floating, np.float64, np.float32, np.float16)):
                return float(obj)
            elif isinstance(obj, (np.bool_,)):
                return bool(obj)
            elif isinstance(obj, np.ndarray):
                return obj.tolist()
        except ImportError:
            pass
        try:
            import pandas as pd
            if isinstance(obj, pd.Timestamp):
                return str(obj)
        except ImportError:
            pass
        return str(obj)


def _short_repr(val, limit=250):
    """Returns a bounded repr string without materializing massive collections or calling repr twice."""
    try:
        import itertools
        if isinstance(val, (list, tuple, set)):
            n = len(val)
            if n > 25:
                head = ', '.join(repr(x) for x in itertools.islice(val, 20))
                if isinstance(val, list):
                    s = f"[{head}, ... ({n} items)]"
                elif isinstance(val, tuple):
                    s = f"({head}, ... ({n} items))"
                else:
                    s = f"set([{head}, ... ({n} items)])"
                return s if len(s) < limit else s[:limit - 3] + '...'
        elif isinstance(val, dict):
            n = len(val)
            if n > 25:
                head = ', '.join(f"{repr(k)}: {repr(v)}" for k, v in itertools.islice(val.items(), 15))
                s = f"{{{head}, ... ({n} keys)}}"
                return s if len(s) < limit else s[:limit - 3] + '...'
    except Exception:
        pass
    r = repr(val)
    return r if len(r) < limit else r[:limit - 3] + '...'


def _summarize_groupby(val, type_name):
    """Summarizes a pandas GroupBy without materializing .groups on large DataFrames (prevents OOM)."""
    try:
        grouper = getattr(val, 'grouper', None)
        group_names = getattr(grouper, 'names', None)
        if not group_names:
            keys_attr = getattr(val, 'keys', None)
            if keys_attr is not None:
                group_names = keys_attr if isinstance(keys_attr, (list, tuple)) else [keys_attr]
        obj = getattr(val, 'obj', None)
        obj_len = len(obj) if obj is not None and hasattr(obj, '__len__') else 0

        if obj_len <= 50000:
            g_keys = list(val.groups.keys())
            sample_keys = [str(k) for k in g_keys[:5]]
            ellipsis = '...' if len(g_keys) > 5 else ''
            return f"{type_name} ({len(g_keys)} groups: {', '.join(sample_keys)}{ellipsis})"

        # Large DataFrame: never trigger .groups (which builds a huge dict of all row-index arrays)
        grouper_dict = getattr(grouper, '__dict__', {}) if grouper is not None else {}
        cached_dict = grouper_dict.get('_cache') or {}
        res_index = grouper_dict.get('result_index')
        if res_index is None and isinstance(cached_dict, dict):
            res_index = cached_dict.get('result_index')

        if res_index is not None:
            n_groups = len(res_index)
            sample_keys = [str(k) for k in list(res_index[:5])]
            ellipsis = '...' if n_groups > 5 else ''
            return f"{type_name} ({n_groups} groups: {', '.join(sample_keys)}{ellipsis})"

        by_str = ', '.join(str(k) for k in group_names if k is not None) if group_names else ''
        if by_str:
            return f"{type_name} (grouped by {by_str}; {obj_len:,} rows)"
        return f"{type_name} ({obj_len:,} rows)"
    except Exception:
        return f"{type_name} (GroupBy object)"


def inspect_variable(name, val):
    try:
        import itertools
        type_name = type(val).__name__
        mod_name = getattr(type(val), '__module__', '')

        info = {
            'name': name,
            'type': type_name,
            'module': mod_name,
            'repr': _short_repr(val, 250)
        }

        # 1. Primitives
        if isinstance(val, (int, float, bool)) or val is None:
            info['category'] = 'primitive'
            info['value'] = val
            info['summary'] = str(val)
            return info

        if isinstance(val, str):
            info['category'] = 'primitive'
            info['value'] = val if len(val) <= 500 else val[:497] + '...'
            info['summary'] = info['repr'] if len(info['repr']) <= 100 else info['repr'][:97] + '...'
            info['length'] = len(val)
            return info

        # 2. Pandas DataFrame
        if ('pandas' in mod_name or hasattr(val, 'to_html')) and type_name == 'DataFrame':
            info['category'] = 'dataframe'
            info['shape'] = [int(val.shape[0]), int(val.shape[1])]
            info['columns'] = [str(c) for c in val.columns]
            info['dtypes'] = {str(k): str(v) for k, v in val.dtypes.items()}
            info['summary'] = f"DataFrame ({val.shape[0]} rows × {val.shape[1]} cols)"
            try:
                preview_df = val.head(50)
                html = preview_df.to_html(
                    classes='table table-striped table-bordered table-condensed table-hover cobo-df-table',
                    border=0,
                    justify='left',
                    max_cols=30
                )
                info['html_table'] = html
            except Exception:
                info['html_table'] = f'<pre>{info["repr"]}</pre>'
            return info

        # 3. Pandas Series
        if ('pandas' in mod_name or hasattr(val, 'to_frame')) and type_name == 'Series':
            info['category'] = 'series'
            info['length'] = len(val)
            info['dtype'] = str(val.dtype)
            info['summary'] = f"Series ({len(val)} items, dtype: {val.dtype})"
            try:
                info['html_table'] = val.head(50).to_frame().to_html(
                    classes='table table-striped table-bordered table-condensed table-hover cobo-df-table',
                    border=0,
                    justify='left'
                )
            except Exception:
                pass
            return info

        # 3b. Pandas GroupBy
        if 'groupby' in mod_name or type_name in ('DataFrameGroupBy', 'SeriesGroupBy'):
            info['category'] = 'groupby'
            info['summary'] = _summarize_groupby(val, type_name)
            return info

        # 4. NumPy ndarray
        if 'numpy' in mod_name and type_name == 'ndarray':
            info['category'] = 'ndarray'
            info['shape'] = [int(s) for s in val.shape]
            info['dtype'] = str(val.dtype)
            info['size'] = int(val.size)
            info['summary'] = f"ndarray (shape: {val.shape}, dtype: {val.dtype})"
            return info

        # 5. Lists & Tuples & Sets
        if isinstance(val, (list, tuple, set)):
            info['category'] = 'list'
            info['length'] = len(val)
            info['summary'] = f"{type_name} ({len(val)} items)"
            items_preview = []
            for idx, item in enumerate(itertools.islice(val, 50)):
                item_rep = _short_repr(item, 120)
                items_preview.append({
                    'index': idx,
                    'type': type(item).__name__,
                    'repr': item_rep
                })
            info['items'] = items_preview
            return info

        # 6. Dictionaries
        if isinstance(val, dict):
            info['category'] = 'dict'
            info['length'] = len(val)
            info['summary'] = f"dict ({len(val)} keys)"
            entries = []
            for k, v in itertools.islice(val.items(), 50):
                k_str = str(k)
                v_rep = _short_repr(v, 120)
                entries.append({
                    'key': k_str,
                    'key_repr': repr(k),
                    'val_type': type(v).__name__,
                    'val_repr': v_rep,
                    'val_length': len(v) if hasattr(v, '__len__') else None
                })
            info['entries'] = entries
            return info

        # 7. Functions
        if isinstance(val, (types.FunctionType, types.LambdaType)):
            info['category'] = 'function'
            info['summary'] = f"def {name}(...)"
            return info

        # Default object
        info['category'] = 'object'
        info['summary'] = info['repr'][:120]
        return info

    except Exception as ex:
        return {
            'name': name,
            'type': type(val).__name__,
            'category': 'unknown',
            'summary': f'Error inspecting: {str(ex)}'
        }


def setup_cobo_environment(script_dir, project_dir):
    import builtins
    orig_open = builtins.open

    def _strip_root_prefix(p):
        if p.startswith('./Root/'):
            return p[7:]
        if p.startswith('Root/'):
            return p[5:]
        if p.startswith('./'):
            return p[2:]
        return p

    def cobo_open(file, *args, **kwargs):
        mode = args[0] if args else kwargs.get('mode', 'r')
        file_str = str(file) if (isinstance(file, str) or hasattr(file, '__fspath__')) else None
        if file_str:
            if any(m in mode for m in ('w', 'a', '+', 'x')):
                try:
                    return orig_open(file, *args, **kwargs)
                except OSError as e:
                    if getattr(e, 'errno', None) == 30:  # Read-only file system
                        clean_rel = _strip_root_prefix(file_str).lstrip('/')
                        tmp_target = os.path.join('/tmp', 'cobo_out', clean_rel)
                        os.makedirs(os.path.dirname(tmp_target), exist_ok=True)
                        return orig_open(tmp_target, *args, **kwargs)
                    raise

            if not os.path.isabs(file_str):
                clean_rel = _strip_root_prefix(file_str).lstrip('/')
                candidates = [
                    file_str,
                    os.path.join(project_dir, file_str),
                    os.path.join(project_dir, 'Root', clean_rel),
                    os.path.join(script_dir, clean_rel),
                    os.path.join('/tmp', 'cobo_out', clean_rel),
                ]
                for cand in candidates:
                    if os.path.exists(cand):
                        try:
                            return orig_open(cand, *args, **kwargs)
                        except Exception:
                            pass

        return orig_open(file, *args, **kwargs)

    builtins.open = cobo_open


def extract_main_defined_names(main_path):
    """
    Extracts all variable, function, and class names explicitly defined or assigned in main.py.
    This guarantees that variables from hidden test files, test fixtures, or testing frameworks
    are strictly excluded from the watch.
    """
    defined_names = set()
    try:
        if not os.path.isfile(main_path):
            return defined_names
        with open(main_path, 'r', encoding='utf-8', errors='ignore') as f:
            code_content = f.read()
        tree = ast.parse(code_content, filename=main_path)
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign):
                for target in node.targets:
                    for t in ast.walk(target):
                        if isinstance(t, ast.Name):
                            defined_names.add(t.id)
            elif isinstance(node, (ast.AugAssign, ast.AnnAssign)):
                if isinstance(node.target, ast.Name):
                    defined_names.add(node.target.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                defined_names.add(node.name)
                all_args = getattr(node.args, 'posonlyargs', []) + node.args.args + getattr(node.args, 'kwonlyargs', [])
                for arg in all_args:
                    if hasattr(arg, 'arg'):
                        defined_names.add(arg.arg)
                if node.args.vararg and hasattr(node.args.vararg, 'arg'):
                    defined_names.add(node.args.vararg.arg)
                if node.args.kwarg and hasattr(node.args.kwarg, 'arg'):
                    defined_names.add(node.args.kwarg.arg)
            elif isinstance(node, ast.ClassDef):
                defined_names.add(node.name)
            elif isinstance(node, ast.Lambda):
                all_args = getattr(node.args, 'posonlyargs', []) + node.args.args + getattr(node.args, 'kwonlyargs', [])
                for arg in all_args:
                    if hasattr(arg, 'arg'):
                        defined_names.add(arg.arg)
                if node.args.vararg and hasattr(node.args.vararg, 'arg'):
                    defined_names.add(node.args.vararg.arg)
                if node.args.kwarg and hasattr(node.args.kwarg, 'arg'):
                    defined_names.add(node.args.kwarg.arg)
            elif isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                for gen in node.generators:
                    for t in ast.walk(gen.target):
                        if isinstance(t, ast.Name):
                            defined_names.add(t.id)
            elif isinstance(node, ast.ExceptHandler):
                if node.name and isinstance(node.name, str):
                    defined_names.add(node.name)
            elif isinstance(node, ast.For):
                for t in ast.walk(node.target):
                    if isinstance(t, ast.Name):
                        defined_names.add(t.id)
            elif isinstance(node, ast.With):
                for item in node.items:
                    if item.optional_vars:
                        for t in ast.walk(item.optional_vars):
                            if isinstance(t, ast.Name):
                                defined_names.add(t.id)
            elif isinstance(node, ast.Global):
                for n in node.names:
                    defined_names.add(n)
            elif hasattr(ast, 'NamedExpr') and isinstance(node, ast.NamedExpr):
                if isinstance(node.target, ast.Name):
                    defined_names.add(node.target.id)
            elif isinstance(node, ast.ImportFrom):
                mod = (node.module or '').lower()
                if not any(t in mod for t in ('test', 'unittest')):
                    for alias in node.names:
                        if not any(t in alias.name.lower() for t in ('test', 'unittest')):
                            defined_names.add(alias.asname or alias.name)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if not any(t in alias.name.lower() for t in ('test', 'unittest')):
                        defined_names.add(alias.asname or alias.name)
    except Exception:
        pass
    return defined_names


def is_test_related(var_name, var_val, target_path):
    """
    Returns True if the variable originates from testing code, unittest framework,
    or any file other than main.py.
    """
    # 1. Unittest framework types, suites, results and test runners
    try:
        import unittest
        if isinstance(var_val, type) and issubclass(var_val, (unittest.TestCase, unittest.TestSuite)):
            return True
        if isinstance(var_val, (unittest.TestCase, unittest.TestSuite, unittest.TestResult, unittest.TestLoader)):
            return True
    except Exception:
        pass

    # 2. Check function / code object origin
    if hasattr(var_val, '__code__'):
        co_fn = getattr(var_val.__code__, 'co_filename', '')
        if co_fn:
            co_fn_clean = co_fn.replace('\\', '/').lower()
            if any(t in co_fn_clean for t in ('/testsubmission/', '/test/', '/tests/', 'subtest.py', 'test.py', '_test.py')):
                return True
            if os.path.basename(co_fn) != 'main.py' and os.path.abspath(co_fn) != os.path.abspath(target_path):
                return True

    # 3. Check class origin
    if isinstance(var_val, type):
        mod = getattr(var_val, '__module__', '')
        if mod and ('unittest' in mod or 'test' in mod.lower()):
            return True
        try:
            import inspect
            class_file = inspect.getfile(var_val)
            if class_file:
                cfile_clean = class_file.replace('\\', '/').lower()
                if any(t in cfile_clean for t in ('/testsubmission/', '/test/', '/tests/', 'subtest.py', 'test.py', '_test.py')):
                    return True
                if os.path.basename(class_file) != 'main.py' and os.path.abspath(class_file) != os.path.abspath(target_path):
                    return True
        except Exception:
            pass

    # 4. Check naming conventions for test classes and objects
    v_lower = var_name.lower()
    if v_lower in ('subtest', 'testsubmission') or v_lower.startswith('test_') or v_lower.endswith('_test'):
        mod = getattr(type(var_val), '__module__', '')
        if 'test' in mod.lower() or 'unittest' in mod:
            return True

    return False


def resolve_main_target(script_dir, project_dir):
    """
    Strictly resolves the target path to main.py, prioritizing Root/src/main.py,
    Root/main.py, or any non-test main.py in the workspace.
    Guarantees that test files are never targeted for execution.
    """
    target_file = 'main.py'
    cobo_json_path = os.path.join(script_dir, 'codeboard.json')
    if os.path.exists(cobo_json_path):
        try:
            with open(cobo_json_path, 'r', encoding='utf-8') as f:
                cfg = json.load(f)
                target_file = cfg.get('TargetFileForRunning') or cfg.get('MainFileForRunning') or 'main.py'
        except Exception:
            pass

    target_clean = target_file.replace('./Root/', '').replace('Root/', '').lstrip('./')

    candidate_paths = []
    if target_clean.endswith('main.py') and not any(t in target_clean.lower() for t in ('testsubmission', 'test/')):
        candidate_paths.append(os.path.join(script_dir, target_clean))
        candidate_paths.append(os.path.join(project_dir, target_clean))

    candidate_paths.extend([
        os.path.join(script_dir, 'src', 'main.py'),
        os.path.join(script_dir, 'main.py'),
        os.path.join(project_dir, 'Root', 'src', 'main.py'),
        os.path.join(project_dir, 'Root', 'main.py'),
        os.path.join(project_dir, 'src', 'main.py'),
        os.path.join(project_dir, 'main.py')
    ])

    for cand in candidate_paths:
        if cand and os.path.isfile(cand) and os.path.basename(cand) == 'main.py':
            return os.path.abspath(cand)

    for root_dir in (script_dir, project_dir):
        if os.path.isdir(root_dir):
            for root, dirs, files in os.walk(root_dir):
                dirs[:] = [d for d in dirs if not any(t in d.lower() for t in ('test', '__pycache__', '.git'))]
                if 'main.py' in files:
                    return os.path.abspath(os.path.join(root, 'main.py'))

    return os.path.abspath(os.path.join(script_dir, 'main.py'))


class CoboInteractiveDebugger(bdb.Bdb):
    def __init__(self, target_path, initial_breakpoints=None, executable_lines=None, func_first_lines=None):
        super().__init__()
        self.target_path = os.path.abspath(target_path)
        self.target_name = os.path.basename(target_path)
        self.project_dir = os.path.dirname(self.target_path)
        self.main_defined_names = extract_main_defined_names(self.target_path)
        self.executable_lines = set(executable_lines or [])
        self.func_first_lines = dict(func_first_lines or {})
        self.initial_breakpoints = [int(b) for b in (initial_breakpoints or [])]
        for b in self.initial_breakpoints:
            self.set_break(self.target_path, b)
        self.has_started = False
        self.last_scope = {}
        self.exit_code = 0

    def snap_bp(self, bp):
        if self.func_first_lines and bp in self.func_first_lines:
            return self.func_first_lines[bp]
        if self.executable_lines:
            if bp in self.executable_lines:
                return bp
            next_lines = [l for l in self.executable_lines if l >= bp]
            return min(next_lines) if next_lines else bp
        return bp

    def is_target_frame(self, frame):
        co_file = os.path.abspath(frame.f_code.co_filename)
        co_file_lower = co_file.lower().replace('\\', '/')
        if any(t in co_file_lower for t in (
            '/testsubmission/', '/test/', '/tests/', 'subtest.py', 'test.py', '_test.py',
            'cobo_debug.py', 'cobo_watch.py', 'site-packages', 'dist-packages',
            '/usr/lib/', '/usr/local/lib/', '<frozen'
        )):
            return False
        if co_file == self.target_path or os.path.basename(co_file) == 'main.py' or os.path.basename(co_file) == self.target_name:
            return True
        if hasattr(self, 'project_dir') and self.project_dir and co_file.startswith(self.project_dir):
            return True
        return False

    def get_active_breakpoints(self):
        breaks = []
        for fn in self.breaks:
            if os.path.basename(fn) == self.target_name or fn == self.target_path:
                breaks.extend(self.breaks[fn])
        return sorted(list(set(breaks)))

    def user_line(self, frame):
        if not self.is_target_frame(frame):
            return

        lineno = frame.f_lineno

        # Always stop on the first executable line and wait for user command (continue, step over, step into)
        if not self.has_started:
            self.has_started = True

        # Snapshot scope
        scope = dict(frame.f_globals)
        scope.update(frame.f_locals)
        self.last_scope = scope

        IGNORE_VARS = {
            '__name__', '__doc__', '__package__', '__loader__', '__spec__',
            '__annotations__', '__builtins__', '__file__', '__cached__'
        }

        variables = []
        for var_name, var_val in scope.items():
            if var_name.startswith('__') or var_name in IGNORE_VARS:
                continue
            if isinstance(var_val, types.ModuleType):
                continue
            if is_test_related(var_name, var_val, self.target_path):
                continue
            # When inside a function frame, all locals and parameters belong to the active function
            if var_name not in frame.f_locals:
                if self.main_defined_names and var_name not in self.main_defined_names:
                    continue
            variables.append(inspect_variable(var_name, var_val))

        type_priority = {'dataframe': 0, 'series': 1, 'groupby': 2, 'dict': 3, 'list': 4, 'ndarray': 5, 'primitive': 6}
        variables.sort(key=lambda x: (type_priority.get(x.get('category'), 7), x.get('name', '')))

        pause_data = {
            'file': os.path.basename(frame.f_code.co_filename) if frame.f_code.co_filename else self.target_name,
            'line': lineno,
            'breakpoints': self.get_active_breakpoints(),
            'variables': variables,
            'count': len(variables)
        }

        payload = json.dumps(pause_data, cls=CoboJsonEncoder)
        b64_payload = base64.b64encode(payload.encode('utf-8')).decode('ascii')
        sys.stdout.flush()
        sys.stderr.flush()
        sys.stdout.write(f"<<<COBO_DEBUG_PAUSED_B64:{b64_payload}>>>\n")
        sys.stdout.flush()

        # Command loop: wait for user action over stdin
        while True:
            line_in = sys.stdin.readline()
            if not line_in:
                self.set_quit()
                return

            cmd_str = line_in.strip()
            if not cmd_str:
                continue

            if cmd_str in ('next', 'n', 'step_over'):
                self.set_next(frame)
                return
            elif cmd_str in ('step', 's', 'step_into'):
                self.set_step()
                return
            elif cmd_str in ('continue', 'c'):
                self.set_continue()
                return
            elif cmd_str in ('return', 'r', 'step_out'):
                self.set_return(frame)
                return
            elif cmd_str in ('quit', 'q', 'stop'):
                self.set_quit()
                return
            elif cmd_str == 'ping':
                sys.stdout.write('<<<COBO_DEBUG_INFO:{"action":"pong"}>>>\n')
                sys.stdout.flush()
            elif cmd_str.startswith('break ') or cmd_str.startswith('b '):
                parts = cmd_str.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    bp = int(parts[1])
                    snapped = self.snap_bp(bp)
                    self.set_break(self.target_path, snapped)
                    res = json.dumps({'action': 'breakpoint_added', 'line': snapped, 'orig_line': bp, 'breakpoints': self.get_active_breakpoints()})
                    sys.stdout.write(f"<<<COBO_DEBUG_INFO:{res}>>>\n")
                    sys.stdout.flush()
            elif cmd_str.startswith('clear ') or cmd_str.startswith('cl '):
                parts = cmd_str.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    bp = int(parts[1])
                    snapped = self.snap_bp(bp)
                    self.clear_break(self.target_path, bp)
                    if snapped != bp:
                        self.clear_break(self.target_path, snapped)
                    res = json.dumps({'action': 'breakpoint_cleared', 'line': bp, 'breakpoints': self.get_active_breakpoints()})
                    sys.stdout.write(f"<<<COBO_DEBUG_INFO:{res}>>>\n")
                    sys.stdout.flush()


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    project_dir = os.getcwd()

    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    if project_dir not in sys.path:
        sys.path.insert(0, project_dir)

    # Disable terminal echo on stdin if connected to a tty
    try:
        import termios
        if sys.stdin.isatty():
            attrs = termios.tcgetattr(sys.stdin)
            attrs[3] = attrs[3] & ~termios.ECHO
            termios.tcsetattr(sys.stdin, termios.TCSANOW, attrs)
    except Exception:
        pass

    setup_cobo_environment(script_dir, project_dir)

    # Strictly resolve target file to main.py
    target_path = resolve_main_target(script_dir, project_dir)

    with open(target_path, 'r', encoding='utf-8') as f:
        code_str = f.read()

    compiled = compile(code_str, target_path, 'exec')

    # Detect all executable line numbers recursively across code objects
    import dis
    def get_all_executable_lines(code_obj):
        lines = set()
        stack = [code_obj]
        while stack:
            co = stack.pop()
            for instr in dis.get_instructions(co):
                if instr.starts_line:
                    lines.add(instr.starts_line)
            for const in co.co_consts:
                if isinstance(const, types.CodeType):
                    stack.append(const)
        return lines

    def get_func_first_lines(code):
        mapping = {}
        try:
            tree = ast.parse(code)
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    for stmt in node.body:
                        # Skip docstrings
                        if isinstance(stmt, ast.Expr) and isinstance(getattr(stmt, 'value', None), (ast.Str, ast.Constant)):
                            val = getattr(stmt.value, 'value', getattr(stmt.value, 's', None))
                            if isinstance(val, str):
                                continue
                        mapping[node.lineno] = stmt.lineno
                        break
        except Exception:
            pass
        return mapping

    executable_lines = get_all_executable_lines(compiled)
    func_first_lines = get_func_first_lines(code_str)

    def snap_bp(bp):
        if bp in func_first_lines:
            return func_first_lines[bp]
        if bp in executable_lines:
            return bp
        next_lines = [l for l in executable_lines if l >= bp]
        return min(next_lines) if next_lines else bp

    # Read initial breakpoints from codeboard.json
    initial_breakpoints = []
    cobo_json_path = os.path.join(script_dir, 'codeboard.json')
    if os.path.exists(cobo_json_path):
        try:
            with open(cobo_json_path, 'r') as f:
                cfg = json.load(f)
                initial_breakpoints = cfg.get('DebugBreakpoints') or []
        except Exception:
            pass

    snapped_breakpoints = list(dict.fromkeys([snap_bp(int(b)) for b in initial_breakpoints if snap_bp(int(b)) is not None]))

    dbg = CoboInteractiveDebugger(target_path, initial_breakpoints=snapped_breakpoints, executable_lines=executable_lines, func_first_lines=func_first_lines)
    sys.argv = [target_path]
    scope = {
        '__name__': '__main__',
        '__file__': target_path,
        '__doc__': None,
        '__builtins__': __builtins__
    }

    had_error = False
    error_info = None

    try:
        dbg.run(compiled, scope, scope)
    except bdb.BdbQuit:
        pass
    except BaseException as e:
        if isinstance(e, SystemExit) and e.code in (0, None):
            pass
        else:
            had_error = True
            error_info = {
                'type': type(e).__name__,
                'message': str(e)
            }
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
    finally:
        # Collect final variables created during the run
        final_scope = {}
        if hasattr(dbg, 'last_scope') and dbg.last_scope:
            final_scope.update(dbg.last_scope)
        if scope:
            final_scope.update(scope)
        if '__main__' in sys.modules:
            final_scope.update(sys.modules['__main__'].__dict__)

        main_defined_names = extract_main_defined_names(target_path)

        IGNORE_EXACT = {
            '__name__', '__doc__', '__package__', '__loader__', '__spec__',
            '__annotations__', '__builtins__', '__file__', '__cached__',
            'cobo_json_default', 'CoboJsonEncoder', 'inspect_variable', 'main',
            'project_dir', 'setup_cobo_environment', 'cobo_open', 'orig_open',
            'snap_bp', 'executable_lines', 'initial_breakpoints', 'snapped_breakpoints',
            'dbg', 'compiled', 'code_str', 'target_path', 'target_file', 'config_path',
            'config_obj', 'scope', 'final_scope', 'CoboInteractiveDebugger', 'dis',
            'extract_main_defined_names', 'is_test_related', 'resolve_main_target',
            'main_defined_names', 'ast', 'had_error', 'error_info',
            'get_all_executable_lines', 'get_func_first_lines', 'func_first_lines'
        }

        final_vars = []
        for var_name, var_val in final_scope.items():
            if var_name.startswith('__') or var_name in IGNORE_EXACT:
                continue
            if isinstance(var_val, types.ModuleType):
                continue
            if hasattr(var_val, '__code__') and getattr(var_val.__code__, 'co_filename', None) == __file__:
                continue
            if is_test_related(var_name, var_val, target_path):
                continue
            if main_defined_names and var_name not in main_defined_names:
                continue
            final_vars.append(inspect_variable(var_name, var_val))

        type_priority = {'dataframe': 0, 'series': 1, 'groupby': 2, 'dict': 3, 'list': 4, 'ndarray': 5, 'primitive': 6}
        final_vars.sort(key=lambda x: (type_priority.get(x.get('category'), 7), x.get('name', '')))

        finish_data = {
            'exitCode': 1 if had_error else 0,
            'hadError': had_error,
            'error': error_info,
            'variables': final_vars,
            'count': len(final_vars)
        }
        finish_payload = json.dumps(finish_data, cls=CoboJsonEncoder)
        b64_finish = base64.b64encode(finish_payload.encode('utf-8')).decode('ascii')

        sys.stdout.flush()
        sys.stderr.flush()
        sys.stdout.write(f"<<<COBO_DEBUG_FINISHED_B64:{b64_finish}>>>\n")
        sys.stdout.flush()


if __name__ == '__main__':
    main()
