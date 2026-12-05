from fastapi import FastAPI

app = FastAPI(title="Smart Campus IoT")


@app.get("/api/v1/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
