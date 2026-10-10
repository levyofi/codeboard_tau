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


def inspect_variable(name, val):
    try:
        type_name = type(val).__name__
        mod_name = getattr(type(val), '__module__', '')

        info = {
            'name': name,
            'type': type_name,
            'module': mod_name,
            'repr': repr(val) if len(repr(val)) < 250 else repr(val)[:247] + '...'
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
            info['summary'] = repr(val) if len(repr(val)) <= 100 else repr(val)[:97] + '...'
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
                info['html_table'] = f'<pre>{repr(val)}</pre>'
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
            try:
                g_keys = list(val.groups.keys())
                sample_keys = [str(k) for k in g_keys[:5]]
                ellipsis = '...' if len(g_keys) > 5 else ''
                info['summary'] = f"{type_name} ({len(g_keys)} groups: {', '.join(sample_keys)}{ellipsis})"
            except Exception:
                info['summary'] = f"{type_name} (GroupBy object)"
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
            for idx, item in enumerate(list(val)[:50]):
                item_rep = repr(item)
                items_preview.append({
                    'index': idx,
                    'type': type(item).__name__,
                    'repr': item_rep if len(item_rep) < 120 else item_rep[:117] + '...'
                })
            info['items'] = items_preview
            return info

        # 6. Dictionaries
        if isinstance(val, dict):
            info['category'] = 'dict'
            info['length'] = len(val)
            info['summary'] = f"dict ({len(val)} keys)"
            entries = []
            for k, v in list(val.items())[:50]:
                k_str = str(k)
                v_rep = repr(v)
                entries.append({
                    'key': k_str,
                    'key_repr': repr(k),
                    'val_type': type(v).__name__,
                    'val_repr': v_rep if len(v_rep) < 120 else v_rep[:117] + '...',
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
        info['summary'] = repr(val)[:120]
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

    def cobo_open(file, *args, **kwargs):
        mode = args[0] if args else kwargs.get('mode', 'r')
        file_str = str(file) if (isinstance(file, str) or hasattr(file, '__fspath__')) else None
        if file_str:
            if any(m in mode for m in ('w', 'a', '+', 'x')):
                try:
                    return orig_open(file, *args, **kwargs)
                except OSError as e:
                    if getattr(e, 'errno', None) == 30:  # Read-only file system
                        clean_rel = file_str.replace('./Root/', '').replace('Root/', '').lstrip('/')
                        tmp_target = os.path.join('/tmp', 'cobo_out', clean_rel)
                        os.makedirs(os.path.dirname(tmp_target), exist_ok=True)
                        return orig_open(tmp_target, *args, **kwargs)
                    raise

            clean_name = os.path.basename(file_str)
            clean_rel = file_str.replace('./Root/', '').replace('Root/', '').lstrip('/')
            candidates = [
                file_str,
                os.path.join(project_dir, file_str),
                os.path.join(project_dir, 'Root', clean_rel),
                os.path.join(script_dir, clean_rel),
                os.path.join(script_dir, clean_name),
                os.path.join('/tmp', 'cobo_out', clean_rel),
                os.path.join('/tmp', 'cobo_out', clean_name),
            ]
            for cand in candidates:
                if os.path.exists(cand):
                    try:
                        return orig_open(cand, *args, **kwargs)
                    except Exception:
                        pass

        return orig_open(file, *args, **kwargs)

    builtins.open = cobo_open


class CoboInteractiveDebugger(bdb.Bdb):
    def __init__(self, target_path, initial_breakpoints=None):
        super().__init__()
        self.target_path = os.path.abspath(target_path)
        self.target_name = os.path.basename(target_path)
        self.project_dir = os.path.dirname(self.target_path)
        self.initial_breakpoints = [int(b) for b in (initial_breakpoints or [])]
        for b in self.initial_breakpoints:
            self.set_break(self.target_path, b)
        self.has_started = False
        self.last_scope = {}
        self.exit_code = 0

    def is_target_frame(self, frame):
        co_file = os.path.abspath(frame.f_code.co_filename)
        return (co_file == self.target_path or 
                os.path.basename(co_file) == self.target_name or 
                co_file.startswith(self.project_dir))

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
            variables.append(inspect_variable(var_name, var_val))

        type_priority = {'dataframe': 0, 'series': 1, 'groupby': 2, 'dict': 3, 'list': 4, 'ndarray': 5, 'primitive': 6}
        variables.sort(key=lambda x: (type_priority.get(x.get('category'), 7), x.get('name', '')))

        pause_data = {
            'file': self.target_name,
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
            elif cmd_str.startswith('break ') or cmd_str.startswith('b '):
                parts = cmd_str.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    bp = int(parts[1])
                    self.set_break(self.target_path, bp)
                    res = json.dumps({'action': 'breakpoint_added', 'line': bp, 'breakpoints': self.get_active_breakpoints()})
                    sys.stdout.write(f"<<<COBO_DEBUG_INFO:{res}>>>\n")
                    sys.stdout.flush()
            elif cmd_str.startswith('clear ') or cmd_str.startswith('cl '):
                parts = cmd_str.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    bp = int(parts[1])
                    self.clear_break(self.target_path, bp)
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

    # Read target and initial breakpoints from codeboard.json
    target_file = 'main.py'
    initial_breakpoints = []
    cobo_json_path = os.path.join(script_dir, 'codeboard.json')
    if os.path.exists(cobo_json_path):
        try:
            with open(cobo_json_path, 'r') as f:
                cfg = json.load(f)
                target_file = cfg.get('TargetFileForRunning') or cfg.get('MainFileForRunning') or 'main.py'
                initial_breakpoints = cfg.get('DebugBreakpoints') or []
        except Exception:
            pass

    target_clean = target_file.replace('./Root/', '').replace('Root/', '').lstrip('./')
    target_path = os.path.join(script_dir, target_clean)
    if not os.path.exists(target_path):
        target_path = os.path.join(script_dir, 'main.py')

    with open(target_path, 'r', encoding='utf-8') as f:
        code_str = f.read()

    compiled = compile(code_str, target_path, 'exec')

    # Detect executable line numbers
    import dis
    executable_lines = set()
    for instr in dis.get_instructions(compiled):
        if instr.starts_line:
            executable_lines.add(instr.starts_line)

    def snap_bp(bp):
        if bp in executable_lines:
            return bp
        next_lines = [l for l in executable_lines if l >= bp]
        return min(next_lines) if next_lines else bp

    snapped_breakpoints = list(dict.fromkeys([snap_bp(int(b)) for b in initial_breakpoints if snap_bp(int(b)) is not None]))

    dbg = CoboInteractiveDebugger(target_path, initial_breakpoints=snapped_breakpoints)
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

        IGNORE_EXACT = {
            '__name__', '__doc__', '__package__', '__loader__', '__spec__',
            '__annotations__', '__builtins__', '__file__', '__cached__',
            'cobo_json_default', 'CoboJsonEncoder', 'inspect_variable', 'main',
            'project_dir', 'setup_cobo_environment', 'cobo_open', 'orig_open',
            'snap_bp', 'executable_lines', 'initial_breakpoints', 'snapped_breakpoints',
            'dbg', 'compiled', 'code_str', 'target_path', 'target_file', 'config_path',
            'config_obj', 'scope', 'final_scope', 'CoboInteractiveDebugger', 'dis',
            'had_error', 'error_info'
        }

        final_vars = []
        for var_name, var_val in final_scope.items():
            if var_name.startswith('__') or var_name in IGNORE_EXACT:
                continue
            if isinstance(var_val, types.ModuleType):
                continue
            if hasattr(var_val, '__code__') and getattr(var_val.__code__, 'co_filename', None) == __file__:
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
