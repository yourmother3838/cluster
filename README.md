# Отказоустойчивый мини-кластер на NestJS (без Docker и БД)

```
клиент → Контроллер :3000 (API, discovery, proxy, балансировщик) → S3 (конфиги)
              ├─ Агент VM2 :3001 → реплики :4000-4100
              └─ Агент VM3 :3001 → реплики :4000-4100
```

## Развёртывание (3 ВМ)
На каждой ВМ: `git clone <репозиторий> && cd <папка>`

    VM1:     sudo CLUSTER_TOKEN=секрет bash deploy/install.sh controller
    VM2, 3:  sudo CLUSTER_TOKEN=секрет bash deploy/install.sh agent

Токен на всех ВМ одинаковый.

Закрываем прямой доступ (на VM2 и VM3; сначала разрешаем SSH):

    sudo ufw allow OpenSSH
    sudo ufw allow from <IP_VM1> to any port 3001 proto tcp
    sudo ufw allow from <IP_VM1> to any port 4000:4100 proto tcp
    sudo ufw enable

На VM1: `sudo ufw allow OpenSSH && sudo ufw allow 3000/tcp && sudo ufw enable`.
Ресурсы реплик доступны снаружи только через `http://<IP_VM1>:3000/api/...`.

## Конфиги в S3
Загрузите `configs/workload.json` в бакет любого S3-совместимого хранилища
и добавьте на VM1 в `/opt/cluster/.env`:

    S3_ENDPOINT=https://storage.yandexcloud.net
    AWS_REGION=ru-central1
    S3_BUCKET=имя-бакета
    AWS_ACCESS_KEY_ID=...
    AWS_SECRET_ACCESS_KEY=...

Затем `sudo systemctl restart cluster-controller`.
Без `S3_BUCKET` берётся локальный файл (только для отладки).

## Сценарии для защиты
На VM1:

    T="-H x-token:секрет -H content-type:application/json"
    watch -n1 'curl -s localhost:3000/status'          # во втором терминале

1. Старт: `curl $T localhost:3000/hosts -d '{"url":"http://<IP_VM2>:3001"}'` → 2 реплики.
2. Увеличение: `curl $T localhost:3000/scale -d '{"replicas":4}'`
3. Уменьшение: `curl $T localhost:3000/scale -d '{"replicas":2}'`
4. Новая нода: добавить VM3 как в п.1, затем увеличить число реплик.
5. Падение реплики: на агенте `pkill -o -f workload.js` → появится новая.
6. Падение хоста: выключить VM3 → реплики переедут на VM2.
7. Автомасштабирование: `while true; do for i in $(seq 8); do curl -s "localhost:3000/api/work?ms=1000" >/dev/null & done; wait; done`
   Реплики растут (до max). После Ctrl+C уменьшаются до запрошенного числа.

## Ограничения
Контроллер один (точка отказа; systemd его перезапускает, реплики он находит заново,
но запрошенное число берётся из конфига). Трафик между ВМ идёт по HTTP: используйте приватную сеть.
