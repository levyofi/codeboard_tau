# -*- coding: utf-8 -*-
"""
Codeboard Variables Watch & Debug Tracer
Inspects user-defined variables (lists, dictionaries, Pandas DataFrames, primitives, etc.)
and exports structured JSON metadata + HTML table representations for Codeboard IDE.
"""
import sys
import os
import json
import types
import traceback
import runpy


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
            except Exception as e:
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
            val_list = list(val)
            for idx, item in enumerate(val_list[:50]):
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


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    os.chdir(script_dir)

    # Determine target file to run
    target_file = 'main.py'
    cobo_json_path = os.path.join(script_dir, 'codeboard.json')
    if os.path.exists(cobo_json_path):
        try:
            with open(cobo_json_path, 'r') as f:
                cfg = json.load(f)
                target_file = cfg.get('TargetFileForRunning') or cfg.get('MainFileForRunning') or 'main.py'
        except Exception:
            pass

    # Normalize target filename
    target_clean = target_file.replace('./Root/', '').replace('Root/', '').lstrip('./')
    target_path = os.path.join(script_dir, target_clean)
    if not os.path.exists(target_path):
        target_path = os.path.join(script_dir, 'main.py')

    # Execute user code
    captured_scope = {}
    sys.argv = [target_path]
    try:
        captured_scope = runpy.run_path(target_path, run_name='__main__')
    except BaseException as e:
        if isinstance(e, SystemExit) and e.code in (0, None):
            pass
        else:
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
            tb = e.__traceback__
            while tb and tb.tb_next:
                tb = tb.tb_next
            if tb:
                crash_vars = dict(tb.tb_frame.f_globals)
                crash_vars.update(tb.tb_frame.f_locals)
                captured_scope = crash_vars

    # Filter and inspect variables
    variables = []
    IGNORE_EXACT = {
        '__name__', '__doc__', '__package__', '__loader__', '__spec__',
        '__annotations__', '__builtins__', '__file__', '__cached__',
        'sys', 'os', 'json', 'types', 'traceback', 'runpy',
        'CoboJsonEncoder', 'inspect_variable', 'main', 'target_path',
        'target_file', 'target_clean', 'cobo_json_path', 'script_dir'
    }

    for var_name, var_val in captured_scope.items():
        if var_name.startswith('__') or var_name in IGNORE_EXACT:
            continue
        if isinstance(var_val, types.ModuleType):
            continue
        if isinstance(var_val, types.FunctionType) and var_val.__code__.co_filename == __file__:
            continue

        var_info = inspect_variable(var_name, var_val)
        variables.append(var_info)

    # Sort variables: DataFrames first, then dicts/lists, then primitives, alphabetically by name
    type_priority = {'dataframe': 0, 'series': 1, 'dict': 2, 'list': 3, 'ndarray': 4, 'primitive': 5}
    variables.sort(key=lambda x: (type_priority.get(x.get('category'), 6), x.get('name', '')))

    # Output watch payload delimited
    sys.stdout.flush()
    sys.stderr.flush()

    try:
        payload = json.dumps({'variables': variables, 'count': len(variables)}, cls=CoboJsonEncoder)
        print("\n<<<COBO_WATCH_DATA_START>>>")
        print(payload)
        print("<<<COBO_WATCH_DATA_END>>>")
        sys.stdout.flush()
    except Exception as e:
        sys.stderr.write(f"\n[COBO_WATCH_ERROR] Failed to serialize watch data: {e}\n")
        sys.stderr.flush()


if __name__ == '__main__':
    main()
