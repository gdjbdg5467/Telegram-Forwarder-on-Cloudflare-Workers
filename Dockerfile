FROM python:3.13-slim

WORKDIR /app

RUN pip install --no-cache-dir telethon==1.46.0

COPY cf-container/relay_cf.py /app/relay_cf.py

# Cloudflare Containers 按请求唤醒：这里用一个常驻进程 + HTTP 保活端点，
# 由 Worker 的 Durable Object alarm 定期 fetch 以避免容器休眠。
EXPOSE 8080

CMD ["python", "-u", "/app/relay_cf.py"]
