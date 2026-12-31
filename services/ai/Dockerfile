FROM docker.io/library/python:3.13-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
# rapidocr pulls in the desktop build of OpenCV, which needs X11 libraries the slim image lacks and
# overwrites the headless build. Put the headless build back so `import cv2` works on a server.
RUN pip install --no-cache-dir -r requirements.txt \
 && pip uninstall -y opencv-python \
 && pip install --no-cache-dir --force-reinstall --no-deps "$(grep '^opencv-python-headless' requirements.txt)"
COPY breeze_ai ./breeze_ai
RUN useradd -r breeze && chown -R breeze /app
USER breeze
# Worker by default. For the HTTP app:
#   docker run ... breeze-ai uvicorn breeze_ai.api:app --host 0.0.0.0 --port 8090
CMD ["python", "-m", "breeze_ai.worker"]
