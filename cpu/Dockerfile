FROM python:3.12-slim AS deps
ENV HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1 HF_HOME=/tmp/hf
RUN pip install --no-cache-dir --only-binary=:all: torch==2.10.0+cpu --index-url https://download.pytorch.org/whl/cpu && pip install --no-cache-dir --only-binary=:all: transformers==5.27.1 && pip check
WORKDIR /service
RUN useradd -u 10001 -M -s /usr/sbin/nologin rai && mkdir /ipc && chown 10001:10001 /ipc
USER 10001:10001
FROM deps AS test
COPY service.py test_service.py ./
CMD ["python", "-m", "unittest", "-v", "test_service"]
FROM deps AS runtime
COPY service.py .
CMD ["python", "service.py"]
