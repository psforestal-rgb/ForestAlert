FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY forestalert ./forestalert
COPY config.yaml ajustes.yaml ./
COPY site ./site
COPY areas ./areas
RUN mkdir -p /app/state
CMD ["python", "-m", "forestalert", "loop"]
