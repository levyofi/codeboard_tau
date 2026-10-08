"""
plotsforcodeboard.py
Codeboard-specific helper module for Tel Aviv University (TAU) courses.
Enables rendering of matplotlib plots and PIL images as HTML inside Codeboard's web terminal.
Optimized to keep Base64 payload sizes well under Codeboard's character limit.
"""
import os
import sys
import io
import base64
import tempfile
import warnings

# Ensure a writable directory for matplotlib cache and suppress warnings
_tmp_dir = os.path.join(tempfile.gettempdir(), 'matplotlib')
try:
    os.makedirs(_tmp_dir, exist_ok=True)
except Exception:
    _tmp_dir = tempfile.gettempdir()

if 'MPLCONFIGDIR' not in os.environ:
    os.environ['MPLCONFIGDIR'] = _tmp_dir

warnings.filterwarnings("ignore", message="Matplotlib created a temporary config/cache directory")

_custom_show = None

try:
    import matplotlib
    # Enforce headless Agg backend so plot rendering doesn't require an X11 display
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt

    def _encode_figure_to_b64(fig, max_chars=12000):
        """
        Saves a matplotlib figure and optimizes the PNG using palette quantization
        so the Base64 output stays safely under Codeboard's console character limit.
        """
        buf = io.BytesIO()
        # Render at moderate DPI suitable for web terminal
        fig.savefig(buf, format='png', dpi=70, bbox_inches='tight')
        buf.seek(0)

        raw_bytes = None
        try:
            from PIL import Image
            im = Image.open(buf)
            opt_buf = io.BytesIO()
            # Quantize to adaptive 64-color palette to reduce size by ~70%
            im.convert('P', palette=Image.ADAPTIVE, colors=64).save(opt_buf, format='PNG', optimize=True)
            raw_bytes = opt_buf.getvalue()
        except Exception:
            raw_bytes = buf.getvalue()

        b64 = base64.b64encode(raw_bytes).decode('utf-8')

        # Fallback to lower dpi if image is still unusually large
        if len(b64) > max_chars:
            buf2 = io.BytesIO()
            fig.savefig(buf2, format='png', dpi=45, bbox_inches='tight')
            buf2.seek(0)
            try:
                from PIL import Image
                im2 = Image.open(buf2)
                opt_buf2 = io.BytesIO()
                im2.convert('P', palette=Image.ADAPTIVE, colors=32).save(opt_buf2, format='PNG', optimize=True)
                raw_bytes2 = opt_buf2.getvalue()
            except Exception:
                raw_bytes2 = buf2.getvalue()
            b64 = base64.b64encode(raw_bytes2).decode('utf-8')

        return b64

    def _custom_show(fig=None, *args, **kwargs):
        """
        Intercepts plt.show() and outputs an HTML <img> tag with base64-encoded PNG,
        allowing Codeboard to render the plot directly in the browser output pane.
        Supports both plt.show() and plt.show(fig).
        """
        target_fig = fig if hasattr(fig, 'savefig') else kwargs.get('fig')
        if target_fig is not None and hasattr(target_fig, 'savefig'):
            figures = [target_fig]
        else:
            fignums = plt.get_fignums()
            if fignums:
                figures = [plt.figure(num) for num in fignums]
            else:
                figures = [plt.gcf()] if plt.get_fignums() else []

        for f in figures:
            img_b64 = _encode_figure_to_b64(f)
            plt.close(f)
            print(f'<img src="data:image/png;base64,{img_b64}" style="max-width: 100%; height: auto;" />')
        sys.stdout.flush()

    plt.show = _custom_show

except ImportError:
    pass

try:
    from PIL import Image

    def _custom_pil_show(self, title=None, **kwargs):
        """
        Intercepts PIL Image.show() and outputs an HTML <img> tag with base64 encoded PNG.
        """
        img = self
        w, h = img.size
        if max(w, h) > 400:
            scale = 400.0 / max(w, h)
            img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))))

        buf = io.BytesIO()
        try:
            opt_img = img.convert('P', palette=Image.ADAPTIVE, colors=64)
            opt_img.save(buf, format='PNG', optimize=True)
        except Exception:
            try:
                img.save(buf, format='PNG')
            except Exception:
                img.convert('RGB').save(buf, format='PNG')

        buf.seek(0)
        img_b64 = base64.b64encode(buf.getvalue()).decode('utf-8')
        print(f'<img src="data:image/png;base64,{img_b64}" style="max-width: 100%; height: auto;" />')
        sys.stdout.flush()

    Image.Image.show = _custom_pil_show

except ImportError:
    pass

show = _custom_show
__all__ = ['show']
