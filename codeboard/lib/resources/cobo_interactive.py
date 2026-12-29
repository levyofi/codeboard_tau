# -*- coding: utf-8 -*-
"""
Codeboard Interactive Python Session Runner (cobo_interactive.py)
Provides a persistent Python REPL / line-by-line execution engine for lecturers:
- Executes single statements, multi-line blocks, selections, or full scripts in a shared namespace
- Auto-displays bare expressions via sys.displayhook without requiring print(...)
- Renders Pandas DataFrames and Series as styled HTML tables and uses repr() for other types
- Streams updated Variables Watch snapshots after every execution
"""
import sys
import os
import re
import json
import types
import traceback
import base64
import ast
import html
import textwrap
import builtins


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

        if ('pandas' in mod_name or hasattr(val, 'to_html')) and type_name == 'DataFrame':
            info['category'] = 'dataframe'
            info['shape'] = [int(val.shape[0]), int(val.shape[1])]
            info['columns'] = [str(c) for c in val.columns]
            info['dtypes'] = {str(k): str(v) for k, v in val.dtypes.items()}
            info['summary'] = f"DataFrame ({val.shape[0]} rows × {val.shape[1]} cols)"
            try:
                preview_df = val.head(50)
                info['html_table'] = preview_df.to_html(
                    classes='table table-striped table-bordered table-condensed table-hover cobo-df-table',
                    border=0,
                    justify='left',
                    max_cols=30
                )
            except Exception:
                info['html_table'] = f'<pre>{html.escape(info["repr"])}</pre>'
            return info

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

        if 'groupby' in mod_name or type_name in ('DataFrameGroupBy', 'SeriesGroupBy'):
            info['category'] = 'groupby'
            info['summary'] = _summarize_groupby(val, type_name)
            return info

        if 'numpy' in mod_name and type_name == 'ndarray':
            info['category'] = 'ndarray'
            info['shape'] = [int(s) for s in val.shape]
            info['dtype'] = str(val.dtype)
            info['size'] = int(val.size)
            info['summary'] = f"ndarray (shape: {val.shape}, dtype: {val.dtype})"
            return info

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

        if isinstance(val, dict):
            info['category'] = 'dict'
            info['length'] = len(val)
            info['summary'] = f"dict ({len(val)} keys)"
            entries = []
            for k, v in itertools.islice(val.items(), 50):
                v_rep = _short_repr(v, 120)
                entries.append({
                    'key': str(k),
                    'key_repr': repr(k),
                    'val_type': type(v).__name__,
                    'val_repr': v_rep,
                    'val_length': len(v) if hasattr(v, '__len__') else None
                })
            info['entries'] = entries
            return info

        if isinstance(val, (types.FunctionType, types.LambdaType)):
            info['category'] = 'function'
            info['summary'] = f"def {name}(...)"
            return info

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


def is_test_related(var_name, var_val, target_path):
    try:
        import unittest
        if isinstance(var_val, type) and issubclass(var_val, (unittest.TestCase, unittest.TestSuite)):
            return True
        if isinstance(var_val, (unittest.TestCase, unittest.TestSuite, unittest.TestResult, unittest.TestLoader)):
            return True
    except Exception:
        pass

    if hasattr(var_val, '__code__'):
        co_fn = getattr(var_val.__code__, 'co_filename', '')
        if co_fn:
            co_fn_clean = co_fn.replace('\\', '/').lower()
            if any(t in co_fn_clean for t in ('/testsubmission/', '/test/', '/tests/', 'subtest.py', 'test.py', '_test.py')):
                return True
            if co_fn == __file__:
                return True

    if isinstance(var_val, type):
        mod = getattr(var_val, '__module__', '')
        if mod and ('unittest' in mod or 'test' in mod.lower()):
            return True

    v_lower = var_name.lower()
    if v_lower in ('subtest', 'testsubmission') or v_lower.startswith('test_') or v_lower.endswith('_test'):
        mod = getattr(type(var_val), '__module__', '')
        if 'test' in mod.lower() or 'unittest' in mod:
            return True

    return False


def resolve_main_target(script_dir, project_dir):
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


def setup_cobo_environment(script_dir, project_dir):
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
                    if getattr(e, 'errno', None) == 30:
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

    def cobo_input(prompt=''):
        if prompt:
            sys.stdout.write(html.escape(str(prompt)))
            sys.stdout.flush()
        line = sys.stdin.readline()
        if not line:
            raise EOFError('EOF when reading a line')
        val = line.rstrip('\r\n')
        sys.stdout.write(html.escape(val) + '\n')
        sys.stdout.flush()
        return val

    builtins.input = cobo_input


def format_interactive_value(val):
    """Formats non-None expression results: HTML tables for DataFrame/Series, repr() otherwise."""
    try:
        type_name = type(val).__name__
        mod_name = getattr(type(val), '__module__', '')

        if ('pandas' in mod_name or hasattr(val, 'to_html')) and type_name == 'DataFrame':
            try:
                table_html = val.to_html(
                    max_rows=16,
                    max_cols=12,
                    show_dimensions=True,
                    escape=True,
                    classes='table table-striped table-bordered table-condensed table-hover cobo-df-table',
                    border=0,
                    justify='left'
                )
                return f'<div class="cobo-repl-html">{table_html}</div>'
            except Exception:
                pass

        if ('pandas' in mod_name or hasattr(val, 'to_frame')) and type_name == 'Series':
            try:
                df_view = val.to_frame()
                table_html = df_view.to_html(
                    max_rows=16,
                    show_dimensions=False,
                    escape=True,
                    classes='table table-striped table-bordered table-condensed table-hover cobo-df-table',
                    border=0,
                    justify='left'
                )
                meta_parts = []
                if getattr(val, 'name', None) is not None:
                    meta_parts.append(f'Name: {html.escape(repr(val.name))}')
                meta_parts.append(f'Length: {len(val)}')
                meta_parts.append(f'dtype: {html.escape(str(val.dtype))}')
                meta_html = f'<div class="cobo-repl-df-dim">{", ".join(meta_parts)}</div>'
                return f'<div class="cobo-repl-html">{table_html}{meta_html}</div>'
            except Exception:
                pass
    except Exception:
        pass

    rep = repr(val)
    if len(rep) > 20000:
        rep = rep[:20000] + f'\n... ({len(rep)} chars total, truncated)'
    return f'<span class="cobo-repl-result">{html.escape(rep)}</span>\n'


def cobo_displayhook(val):
    if val is None:
        return
    builtins._ = val
    sys.stdout.write(format_interactive_value(val))
    sys.stdout.flush()


def _is_blank_or_comment(line):
    s = line.strip()
    return (not s) or s.startswith('#')


def _leading_indent(line):
    expanded = line.expandtabs(4)
    return len(expanded) - len(expanded.lstrip(' '))


_CONTINUATION_RE = re.compile(r'^(?:elif\b|else\s*:|except\b|finally\s*:|case\b)')
_COMPOUND_CLAUSE_TYPES = None


def _can_have_trailing_clauses(node):
    global _COMPOUND_CLAUSE_TYPES
    if _COMPOUND_CLAUSE_TYPES is None:
        types_list = [ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try]
        if hasattr(ast, 'Match'):
            types_list.append(ast.Match)
        if hasattr(ast, 'TryStar'):
            types_list.append(ast.TryStar)
        _COMPOUND_CLAUSE_TYPES = tuple(types_list)
    return isinstance(node, _COMPOUND_CLAUSE_TYPES)


def _is_incomplete_syntax_error(err):
    msg = (err.msg or '').lower() if hasattr(err, 'msg') else str(err).lower()
    if isinstance(err, IndentationError):
        return 'expected an indented block' in msg
    return any(tok in msg for tok in (
        'was never closed',
        'eof',
        'unterminated',
        'expected an indented block'
    ))


def _consume_indented_block(lines, after_idx, base_indent):
    """Advances from after_idx across all lines indented deeper than base_indent."""
    last_included = after_idx - 1
    j = after_idx
    while j < len(lines):
        if _is_blank_or_comment(lines[j]):
            j += 1
            continue
        if _leading_indent(lines[j]) > base_indent:
            last_included = j
            j += 1
        else:
            break
    return last_included


def extract_statement_at_line(full_code, cursor_line):
    """
    Extracts the complete Python statement or compound block starting at or after cursor_line (1-indexed).
    Returns dict { code, start_line, end_line, next_line } or None if no runnable lines remain.
    """
    lines = full_code.splitlines()
    if not lines:
        return None

    idx = max(0, min(int(cursor_line or 1) - 1, len(lines) - 1))
    while idx < len(lines) and _is_blank_or_comment(lines[idx]):
        idx += 1

    if idx >= len(lines):
        return None

    start_idx = idx
    base_indent = _leading_indent(lines[start_idx])
    end_idx = start_idx

    # Handle leading @decorator lines (including multi-line decorator calls) attached to def/class
    if lines[start_idx].lstrip().startswith('@'):
        j = start_idx
        while j < len(lines):
            if _is_blank_or_comment(lines[j]):
                j += 1
                continue
            if _leading_indent(lines[j]) == base_indent and lines[j].lstrip().startswith('@'):
                # Complete this decorator expression (in case it spans multiple lines)
                dec_end = j
                while dec_end < len(lines):
                    dec_text = textwrap.dedent('\n'.join(lines[j:dec_end + 1])).lstrip()
                    if dec_text.startswith('@'):
                        dec_text = dec_text[1:]
                    try:
                        ast.parse(dec_text, '<decorator>', 'eval')
                        break
                    except SyntaxError as dec_err:
                        if _is_incomplete_syntax_error(dec_err):
                            dec_end += 1
                            continue
                        break
                end_idx = min(dec_end, len(lines) - 1)
                j = end_idx + 1
                continue
            if _leading_indent(lines[j]) == base_indent:
                end_idx = j
            break

    # Expand until chunk parses cleanly or reaches EOF
    while end_idx < len(lines):
        chunk = textwrap.dedent('\n'.join(lines[start_idx:end_idx + 1]))
        try:
            parsed = ast.parse(chunk, '<editor>', 'exec')
            # If the parsed statement is a compound block that may have trailing clauses (elif/else/except/finally/case),
            # check if the next non-blank line at base_indent is a continuation clause
            if parsed.body and _can_have_trailing_clauses(parsed.body[-1]):
                peek = end_idx + 1
                while peek < len(lines) and _is_blank_or_comment(lines[peek]):
                    peek += 1
                if peek < len(lines) and _leading_indent(lines[peek]) == base_indent:
                    if _CONTINUATION_RE.match(lines[peek].lstrip()):
                        # Include the continuation header and its body
                        end_idx = peek
                        # First complete the header if multi-line, then consume its body
                        while end_idx < len(lines):
                            sub_chunk = textwrap.dedent('\n'.join(lines[start_idx:end_idx + 1]))
                            try:
                                ast.parse(sub_chunk, '<editor>', 'exec')
                                break
                            except SyntaxError as sub_err:
                                if isinstance(sub_err, IndentationError) and 'expected an indented block' in (sub_err.msg or '').lower():
                                    body_end = _consume_indented_block(lines, end_idx + 1, base_indent)
                                    if body_end > end_idx:
                                        end_idx = body_end
                                        break
                                    else:
                                        end_idx += 1
                                        break
                                elif _is_incomplete_syntax_error(sub_err):
                                    end_idx += 1
                                else:
                                    break
                        continue
            break
        except SyntaxError as err:
            if isinstance(err, IndentationError) and 'expected an indented block' in (err.msg or '').lower():
                body_end = _consume_indented_block(lines, end_idx + 1, base_indent)
                if body_end > end_idx:
                    end_idx = body_end
                    continue
                break
            elif _is_incomplete_syntax_error(err):
                end_idx += 1
                continue
            else:
                break

    end_idx = min(end_idx, len(lines) - 1)
    code_str = textwrap.dedent('\n'.join(lines[start_idx:end_idx + 1]))

    # Find next non-blank, non-comment line after end_idx
    next_idx = end_idx + 1
    while next_idx < len(lines) and _is_blank_or_comment(lines[next_idx]):
        next_idx += 1

    next_line = (next_idx + 1) if next_idx < len(lines) else None

    return {
        'code': code_str,
        'start_line': start_idx + 1,
        'end_line': end_idx + 1,
        'next_line': next_line
    }


def echo_command(code_str):
    lines = code_str.splitlines()
    if not lines:
        return
    parts = []
    for idx, ln in enumerate(lines):
        prompt = '&gt;&gt;&gt; ' if idx == 0 else '... '
        parts.append(f'<span class="cobo-repl-prompt">{prompt}</span>{html.escape(ln)}')
    joined = '\n'.join(parts)
    sys.stdout.write(f'<div class="cobo-repl-cmd">{joined}</div>')
    sys.stdout.flush()


def collect_variables(ns, target_path):
    IGNORE_EXACT = {
        '__name__', '__doc__', '__package__', '__loader__', '__spec__',
        '__annotations__', '__builtins__', '__file__', '__cached__', '_'
    }
    variables = []
    for var_name, var_val in list(ns.items()):
        if var_name.startswith('__') or var_name in IGNORE_EXACT:
            continue
        if isinstance(var_val, types.ModuleType):
            continue
        if is_test_related(var_name, var_val, target_path):
            continue
        variables.append(inspect_variable(var_name, var_val))

    type_priority = {'dataframe': 0, 'series': 1, 'groupby': 2, 'dict': 3, 'list': 4, 'ndarray': 5, 'primitive': 6}
    variables.sort(key=lambda x: (type_priority.get(x.get('category'), 7), x.get('name', '')))
    return variables


def emit_done(ns, target_path, action, had_error=False, error_info=None, start_line=None, end_line=None, next_line=None):
    sys.stdout.flush()
    sys.stderr.flush()
    variables = collect_variables(ns, target_path)
    payload = json.dumps({
        'action': action,
        'variables': variables,
        'count': len(variables),
        'hadError': had_error,
        'error': error_info,
        'startLine': start_line,
        'endLine': end_line,
        'nextLine': next_line
    }, cls=CoboJsonEncoder)
    b64 = base64.b64encode(payload.encode('utf-8')).decode('ascii')
    sys.stdout.write(f"<<<COBO_INTERACTIVE_DONE_B64:{b64}>>>\n")
    sys.stdout.flush()


def execute_code_in_ns(code_str, exec_filename, ns, line_offset=0, echo_per_stmt=False):
    clean_code = textwrap.dedent(code_str)
    tree = ast.parse(clean_code, exec_filename, 'exec')
    prev_hook = sys.displayhook
    sys.displayhook = cobo_displayhook
    try:
        for stmt in tree.body:
            if echo_per_stmt:
                seg = ast.get_source_segment(clean_code, stmt)
                if seg:
                    seg_lines = seg.splitlines()
                    if len(seg_lines) > 4:
                        echo_command(seg_lines[0] + f'\n    # ... ({len(seg_lines)} lines)')
                    else:
                        echo_command(seg)
            mod = ast.Interactive(body=[stmt])
            if line_offset:
                ast.increment_lineno(mod, line_offset)
            ast.fix_missing_locations(mod)
            code_obj = compile(mod, exec_filename, 'single')
            exec(code_obj, ns, ns)
    finally:
        sys.displayhook = prev_hook


def handle_command(cmd, ns, target_path):
    action = cmd.get('action', 'repl')
    filename = cmd.get('filename') or os.path.basename(target_path) or 'main.py'

    sys.stdout.write("<<<COBO_INTERACTIVE_BUSY>>>\n")
    sys.stdout.flush()

    had_error = False
    error_info = None
    start_line = None
    end_line = None
    next_line = None

    try:
        if action == 'exec_line':
            full_code = cmd.get('code') or ''
            cursor_line = cmd.get('line') or 1
            extracted = extract_statement_at_line(full_code, cursor_line)
            if not extracted:
                sys.stdout.write('<span class="cobo-repl-note">-- End of file (no more executable lines below cursor) --\n</span>')
                sys.stdout.flush()
            else:
                start_line = extracted['start_line']
                end_line = extracted['end_line']
                next_line = extracted['next_line']
                echo_command(extracted['code'])
                execute_code_in_ns(extracted['code'], filename, ns, line_offset=start_line - 1, echo_per_stmt=False)
        elif action == 'exec_all':
            full_code = cmd.get('code') or ''
            lines_count = len(full_code.splitlines())
            if lines_count > 0:
                start_line = 1
                end_line = lines_count
            execute_code_in_ns(full_code, filename, ns, line_offset=0, echo_per_stmt=True)
        else:
            # 'exec_code' (selection) or 'repl' (terminal input)
            code_str = cmd.get('code') or ''
            if code_str.strip():
                echo_command(textwrap.dedent(code_str))
                execute_code_in_ns(code_str, '<interactive>', ns, line_offset=0, echo_per_stmt=False)
    except SystemExit:
        raise
    except BaseException as e:
        had_error = True
        error_info = {
            'type': type(e).__name__,
            'message': str(e)
        }
        tb_str = traceback.format_exc()
        sys.stdout.write(f'<span class="cobo-repl-error">{html.escape(tb_str)}</span>')
        if not tb_str.endswith('\n'):
            sys.stdout.write('\n')
        sys.stdout.flush()

    emit_done(ns, target_path, action, had_error=had_error, error_info=error_info,
              start_line=start_line, end_line=end_line, next_line=next_line)


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    project_dir = os.getcwd()

    target_path = resolve_main_target(script_dir, project_dir)
    target_dir = os.path.dirname(target_path)

    for p in (target_dir, script_dir, project_dir):
        if p and p not in sys.path:
            sys.path.insert(0, p)

    try:
        import termios
        if sys.stdin.isatty():
            attrs = termios.tcgetattr(sys.stdin)
            attrs[3] = attrs[3] & ~termios.ECHO
            termios.tcsetattr(sys.stdin, termios.TCSANOW, attrs)
    except Exception:
        pass

    setup_cobo_environment(script_dir, project_dir)

    # Pre-hook matplotlib/PIL for inline HTML rendering without polluting user namespace
    try:
        import plotsforcodeboard  # noqa: F401
    except Exception:
        pass

    sys.argv = [target_path]
    ns = {
        '__name__': '__main__',
        '__file__': target_path,
        '__doc__': None,
        '__builtins__': builtins
    }

    ready_b64 = base64.b64encode(json.dumps({'status': 'ready'}).encode('utf-8')).decode('ascii')
    sys.stdout.write(f"<<<COBO_INTERACTIVE_READY_B64:{ready_b64}>>>\n")
    sys.stdout.flush()

    pending_parts = []

    while True:
        line_in = sys.stdin.readline()
        if not line_in:
            break

        stripped = line_in.strip()
        if not stripped:
            continue

        if stripped == '<<<COBO_INTERACTIVE_QUIT>>>' or stripped == 'quit':
            break

        if stripped == '<<<COBO_PING>>>' or stripped == 'ping':
            sys.stdout.write("<<<COBO_INTERACTIVE_PONG>>>\n")
            sys.stdout.flush()
            continue

        if stripped.startswith('<<<COBO_EXEC_PART:') and stripped.endswith('>>>'):
            part = stripped[len('<<<COBO_EXEC_PART:'):-3]
            pending_parts.append(part)
            continue

        if stripped == '<<<COBO_EXEC_COMMIT>>>':
            b64_data = ''.join(pending_parts)
            pending_parts = []
            try:
                cmd = json.loads(base64.b64decode(b64_data).decode('utf-8'))
            except Exception as ex:
                sys.stdout.write(f'<span class="cobo-repl-error">Interactive protocol error: {html.escape(str(ex))}\n</span>')
                sys.stdout.flush()
                continue
            try:
                handle_command(cmd, ns, target_path)
            except SystemExit:
                break
            continue

        if stripped.startswith('<<<COBO_EXEC_B64:') and stripped.endswith('>>>'):
            b64_data = stripped[len('<<<COBO_EXEC_B64:'):-3]
            try:
                cmd = json.loads(base64.b64decode(b64_data).decode('utf-8'))
            except Exception as ex:
                sys.stdout.write(f'<span class="cobo-repl-error">Interactive protocol error: {html.escape(str(ex))}\n</span>')
                sys.stdout.flush()
                continue
            try:
                handle_command(cmd, ns, target_path)
            except SystemExit:
                break
            continue

        # Fallback: raw REPL line typed directly
        try:
            handle_command({'action': 'repl', 'code': line_in.rstrip('\r\n')}, ns, target_path)
        except SystemExit:
            break


if __name__ == '__main__':
    main()
