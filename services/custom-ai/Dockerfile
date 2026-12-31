FROM docker.io/library/python:3.13-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
 # Local text reader for lettering drawn as strokes. --no-deps keeps it from pulling in the desktop OpenCV build.
 && pip install --no-cache-dir --no-deps rapidocr-onnxruntime==1.2.3
COPY breeze_custom ./breeze_custom
COPY web ./web
RUN useradd -r breeze && chown -R breeze /app
USER breeze
# Job-queue worker by default (only claims jobs whose input has "engine": "custom").
# The standalone review screen has no login, so it is not started on staging:
#   docker run ... breeze-custom-ai uvicorn breeze_custom.app:app --host 0.0.0.0 --port 8090
CMD ["python", "-m", "breeze_custom.worker"]
