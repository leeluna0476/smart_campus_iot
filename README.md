# smart_campus_iot

인천대학교 네트워크구조및설계 기말 프로젝트입니다.

## 처음 실행하기

Git과 Docker Compose v2가 필요합니다. Docker Desktop을 사용한다면 먼저 실행합니다. 첫 빌드에서는 컨테이너 이미지와 Python 패키지를 내려받으므로 인터넷에 연결되어 있어야 합니다. 앱은 호스트의 8000번 포트를 사용합니다.

```sh
git clone https://github.com/leeluna0476/smart_campus_iot.git
cd smart_campus_iot
docker compose version
docker compose up -d --build
docker compose ps
```

이미 내려받은 저장소라면 `compose.yaml`이 있는 저장소 루트에서 Docker 명령부터 실행합니다. 기본 실행에는 `.env`가 필요 없으며, MQTT 브로커(`mosquitto`), FastAPI 앱(`app`), 센서 시뮬레이터(`sim`)가 함께 뜹니다.

## 동작 확인

1. `docker compose ps`에서 세 서비스가 실행 중이고 `app`이 `healthy`인지 확인합니다. 브라우저에서 준비 상태를 열어 `{"status":"ok"}`가 표시되면 앱이 MQTT 구독을 마친 상태입니다. [준비 상태](http://localhost:8000/api/v1/ready)
2. 대시보드를 열고 아래 `viewer` 계정으로 로그인합니다. **실시간 연결됨**이 표시되고 방별 기기 카드가 나타나면, 몇 차례 수신을 기다려 전력 값과 그래프가 갱신되는지 확인합니다. [대시보드](http://localhost:8000)
3. 로그아웃하고 `manager` 계정으로 로그인합니다. `vent-01` 카드에서 **환기 켜기**, **환기 끄기**를 차례로 눌러 응답과 상태 변화를 확인합니다.

| 역할 | 아이디 | 기본 비밀번호 | 화면 권한 |
| --- | --- | --- | --- |
| 조회 | `viewer` | `viewer-pass` | 기기 상태, 그래프, 경보 조회 |
| 관리 | `manager` | `manager-pass` | 조회 및 환기장치 켜기·끄기 |

경보를 바로 확인하려면 아래 명령으로 `co2-01`의 측정값을 30초 동안 높입니다. 다음 측정이 들어오면 대시보드의 **최근 경보**에서 해당 기기의 **CO₂ 급증**을 확인할 수 있습니다.

```sh
docker compose exec sim simctl fault co2-01 spike -d 30
```

기동에 실패하거나 기기가 표시되지 않으면 `docker compose ps -a`와 `docker compose logs --tail=100 app mosquitto sim`으로 상태와 로그를 확인합니다. 8000번 포트가 이미 사용 중이라면 해당 포트를 사용하는 서비스를 종료한 후 다시 실행합니다. 로그인에 실패하면 저장소의 `.env`나 현재 터미널의 `VIEWER_PW`, `MANAGER_PW`에 별도 비밀번호를 설정했는지 확인합니다.

API는 실행 중인 Swagger UI에서 호출해 볼 수 있습니다. [API 문서](http://localhost:8000/docs) · [API 명세](CONTRACT.md)

## 이전 실행 데이터 없이 시작하기

`docker compose down`은 컨테이너를 종료하고 SQLite 볼륨(`appdata`)을 보존합니다. 같은 프로젝트를 다시 실행하면 저장된 측정값, 경보, 명령 결과가 이어집니다. 시뮬레이터는 재시작할 때 측정 순번을 처음부터 부여하므로 기존 DB를 재사용하면 같은 기기·순번의 새 측정값이 중복으로 처리될 수 있습니다.

### 기존 기록을 보존하고 새로 실행

아직 사용한 적 없는 Compose 프로젝트 이름을 지정하면 빈 `appdata` 볼륨에서 시작합니다. 같은 이름의 디렉터리에 새로 복제하면 기본 프로젝트 이름도 같아서 기존 볼륨을 다시 사용할 수 있습니다. 아래의 `campus-clean-01`은 예시이며, 실행 전에 `docker volume ls`로 `<프로젝트 이름>_appdata` 볼륨이 없는지 확인합니다.

기존 스택이 8000번 포트를 사용 중이면 그 스택을 실행할 때 사용한 디렉터리와 프로젝트 옵션으로 `docker compose down`을 실행해 포트를 비웁니다.

```sh
docker compose --env-file .env.example -f compose.yaml -p campus-clean-01 up -d --build
docker compose --env-file .env.example -f compose.yaml -p campus-clean-01 ps
```

이 명령은 `.env.example`의 테스트 설정을 사용합니다. 현재 셸에 `VIEWER_PW`나 `MANAGER_PW` 환경 변수가 있으면 파일보다 우선하므로 기본 계정으로 확인하려면 해당 변수를 해제합니다.

대시보드 주소와 확인 순서는 같습니다. 경보 테스트나 로그 확인을 할 때도 `docker compose` 뒤에 `--env-file .env.example -f compose.yaml -p campus-clean-01`을 붙입니다. 확인을 마친 뒤 다음 명령으로 이 프로젝트를 종료합니다. 이후에도 새 데이터로 시작하려면 사용하지 않은 프로젝트 이름을 선택합니다.

```sh
docker compose --env-file .env.example -f compose.yaml -p campus-clean-01 down
```

### 현재 프로젝트의 기록을 지우고 다시 실행

기존 이력이 필요 없을 때는 컨테이너와 함께 볼륨을 삭제한 뒤 다시 실행합니다. `--volumes`는 해당 프로젝트에 저장된 측정값, 경보, 명령 결과를 삭제합니다. 기동할 때 `-p`로 프로젝트 이름을 지정했다면 두 명령에도 그 이름을 지정합니다.

```sh
docker compose down --volumes
docker compose up -d --build
```

## 모니터링

- 방별로 기기를 묶어 최신값, 마지막 수신 시각, `online`·`stale`·`offline` 상태를 표시합니다.
- 온습도 센서는 최신 온도·상대습도·불쾌지수를 게이지로 표시합니다. 온도 20–26 °C와 상대습도 40–60%를 대시보드의 쾌적 구간으로 표시하며, 불쾌지수에는 [부산지방기상청의 산식과 4단계 기준](https://www.kma.go.kr/kma/servlet/NeoboardProcess?bid=press2&callback=&fno=1&k=ATC201107141403541_0496671d-4f81-49b2-b844-583c828c81ec.pdf&mode=download&num=1553#page=2)을 적용합니다.
- CO₂ 센서는 최신 농도(ppm)와 최근 5분 또는 30분의 추이를 표시합니다. 경보 기준인 2,500 ppm은 점선으로 표시하고, 기준에 도달한 선은 주황색으로 그립니다. 같은 방의 환기장치가 가동된 구간은 그래프 아래 초록색 띠로 표시합니다.
- 전력 센서는 현재 전력과 최근 5분의 추이를 표시합니다. 과부하 기준인 600 W를 점선으로 표시하고 기준에 도달한 구간의 선은 주황색으로 그립니다. 에너지는 한국 시간 자정부터의 총사용량과 시간별 사용량을 표시합니다. 연속 누적값의 차이를 구간 길이에 비례해 배분하며, 계량기 초기화 등으로 차이를 구할 수 없는 구간은 집계에서 제외합니다.
- 재실 센서는 현재 인원, 정원, 점유율과 최근 5분의 인원 변화를 표시합니다. 점유율 80%부터 혼잡, 100%는 만석으로 표시합니다. 정원을 넘기면 초과 인원도 표시합니다.
- 시계열 그래프의 가로축은 서버가 받은 시각을 현재 기준 초 또는 분으로 표시합니다. 기본 조회 범위는 최근 5분이며, IMU의 가속도 3축과 자이로 3축은 최근 15초를 보여 줍니다. IMU 묶음의 샘플 간격은 MQTT 데이터의 `hz`를 사용합니다.
- 세로축의 단위는 메시지의 `unit`을 사용합니다. 정원은 별도 단위가 없으면 재실 인원과 같은 단위를 사용합니다. 문과 환기장치의 상태는 각각 `closed/open`, `off/on` 계단 그래프로 표시합니다.
- MQTT는 내부 네트워크의 `mosquitto:1883`에서 계정 및 ACL로 보호합니다. 브라우저는 8000번 포트에서 FastAPI를 통해서만 데이터를 받고, REST는 Bearer JWT, SSE는 쿼리의 JWT로 인증합니다.

## 저장과 장애 처리

- SQLite는 `appdata` 볼륨에 읽기 이력, 경보, 명령 결과를 저장합니다. 측정값은 저장 전에 검증하고 `(device_id, seq)`로 중복을 제거합니다. 화면은 최근 구간만 읽고, 계약의 조회 API는 저장된 이력을 페이지 단위로 반환합니다.
- 마지막 연결 메시지가 `offline`이면 이를 우선합니다. 데이터가 30초 넘게 끊기면 `stale`로 표시하고, 환기장치는 90초를 적용하며 문 센서는 제외합니다.
- 경보는 서버 수신 시각을 기준으로 판정합니다. 끝난 뒤 60초 안에 다시 발생하면 한 구간으로 처리하며, 문 열림은 120초부터 경보로 기록합니다.
- 환기장치의 ACK를 최대 12초 기다립니다. ACK가 없으면 명령 후 도착한 상태 보고로 적용 여부를 확인합니다. 같은 `Idempotency-Key`를 사용한 요청은 10분 동안 동일한 결과를 받습니다.
