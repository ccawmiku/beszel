FROM python:3.13-alpine
WORKDIR /app
COPY --chmod=0444 bridge.py .
USER 65534:65534
ENTRYPOINT ["python3", "/app/bridge.py"]
CMD ["sync"]
