# syntax=docker/dockerfile:1

# ---------- stage 1: compile the solver ----------
# Boost and Eigen are needed only as headers here: `otool -L` on the macOS build
# shows solver_cli links nothing but the C++ runtime, so the image that actually
# runs it needs neither library installed.
FROM debian:bookworm-slim AS build

RUN apt-get update && apt-get install -y --no-install-recommends \
        g++ make libboost-dev libeigen3-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY native/ ./native/

# Override the Homebrew paths and drop -march=native (see native/Makefile).
RUN make -C native \
        CXXFLAGS="-std=c++17" \
        BOOSTPATH=/usr/include \
        EIGENPATH=/usr/include/eigen3 \
    && test -x native/solver_cli

# ---------- stage 2: runtime ----------
FROM python:3.11-slim

# libgomp is pulled in by scipy's linear algebra; nothing else is needed at
# runtime because the solver is statically header-only apart from libstdc++.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt gunicorn

COPY *.py ./
COPY --from=build /src/native/solver_cli /app/native/solver_cli

# The mounted volume; JOBS_DIR points inside it so job outputs outlive a restart.
RUN mkdir -p /data/jobs
ENV JOBS_DIR=/data/jobs \
    SOLVER_BIN=/app/native/solver_cli \
    PLANNER_HOST=0.0.0.0 \
    PLANNER_PORT=8000 \
    PYTHONUNBUFFERED=1

EXPOSE 8000

# Exactly one worker, on purpose: `jobs` in app.py is an in-process dict, so a
# second worker would answer /api/jobs/<id> with "unknown job" for solves the
# first one is running. Threads let the poll requests be served while the solve
# thread works. The timeout covers a long solve holding the worker.
CMD ["gunicorn", "--bind", "0.0.0.0:8000", \
     "--workers", "1", "--threads", "8", \
     "--timeout", "1800", "--graceful-timeout", "30", \
     "app:app"]
