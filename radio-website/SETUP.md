# Radio website setup (on the VPS)  -  one domain: radyoastig.duckdns.org

Result:
- https://radyoastig.duckdns.org/            -> your custom player page (public)
- https://radyoastig.duckdns.org/;           -> the audio stream (used by the player)
- https://radyoastig.duckdns.org/admin.cgi   -> Shoutcast admin login (still password protected)
- https://radyoastig.duckdns.org/banner      -> banner for Facebook Live (OBS Browser Source)

## 1. Clone the repo on the VPS
    sudo apt-get update && sudo apt-get install -y git
    sudo git clone https://github.com/Totskkki/otsav-streamer.git /opt/radio-site

## 2. Configure & install the service (on the VPS)
    cd /opt/radio-site/radio-website
    sudo cp .env.example .env
    sudo nano .env                                       # set STATION_NAME and FACEBOOK_URL
    sudo chmod -R a+rX /opt/radio-site
    sudo cp /opt/radio-site/radio-website/radio-site.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now radio-site
    sudo ufw allow 8080/tcp
    curl http://127.0.0.1:8080/api/nowplaying            # should print JSON

## 3. Route the domain (Dokploy / Traefik)
Replace the content of the existing file with traefik-radio.yml (edit the domain/IP if different):
    sudo nano /etc/dokploy/traefik/dynamic/shoutcast.yml

## 4. Test
Open https://radyoastig.duckdns.org/ and press play.

## Later changes (update via Git)
- Pull updates & restart:  cd /opt/radio-site && sudo git pull && sudo systemctl restart radio-site
- Edit station settings:   sudo nano /opt/radio-site/radio-website/.env && sudo systemctl restart radio-site
- Check the service:       sudo systemctl status radio-site
- See errors:              sudo journalctl -u radio-site -n 30 --no-pager

## Facebook Live
Use /banner as the video picture in OBS (Sources > + > Browser, 1280 x 720) and paste this in the live description:

  Music muted on Facebook? Listen live without interruptions:
  https://radyoastig.duckdns.org/


cd /opt/radio-site && sudo git pull
# Magdagdag ng: UPLOAD_TOKEN=your-secret-token  sa .env at .env.digos
sudo nano /opt/radio-site/radio-website/.env
sudo nano /opt/radio-site/radio-website/.env.digos
sudo systemctl restart radio-site radio-site-digos