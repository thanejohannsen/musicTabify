"""Deploys the musicTabify splitter (app.py) to Modal as a web endpoint.

    modal deploy server/modal_app.py

The URL is https://<workspace>--musictabify-splitter-web.modal.run. Containers start on demand and shut down
after 5 idle minutes, so you only pay (from Modal's free monthly credits) while a clip is being split.
"""

from pathlib import Path

import modal

HERE = Path(__file__).parent

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("torch==2.5.1", index_url="https://download.pytorch.org/whl/cpu")
    .pip_install_from_requirements(str(HERE / "requirements.txt"))
    # Bake the model weights into the image so cold starts don't download them.
    .run_commands("python -c \"from demucs.pretrained import get_model; get_model('htdemucs'); get_model('htdemucs_6s')\"")
    .add_local_file(str(HERE / "app.py"), "/root/splitter_app.py")
)

app = modal.App("musictabify-splitter")


@app.function(image=image, cpu=4.0, memory=4096, timeout=600, scaledown_window=300, max_containers=2)
@modal.asgi_app()
def web():
    from splitter_app import app as fastapi_app

    return fastapi_app
