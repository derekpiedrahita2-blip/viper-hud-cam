# VIPER HUD CAM

Standalone installable mobile web camera PWA (`fullscreen`, pure `#000000` AMOLED) tuned for the Samsung Galaxy A26 (6.7-inch Super AMOLED, portrait and landscape).

## Features
- Full-screen edge-to-edge rear camera viewfinder (`getUserMedia`, ideal `1920×1080`) with rear/front flip toggle.
- Initial `ARM CAM` activation tap that opens the camera, requests `DeviceOrientationEvent` permission, and unlocks Web Audio.
- Vector HUD canvas in phosphor green (`#39ff14`) and lock-on amber (`#ffb000`): top compass tape, 3D gyro pitch ladder (tracks pull up/down and bank left/right in portrait and landscape), low-pass smoothed reticle parallax, and top-right proximity radar sweep.
- On-device person detection (~8 fps) via TensorFlow.js + COCO-SSD (`lite_mobilenet_v2`, `person` class only). Displays rotated `BANDIT` diamonds; holding a target inside the center reticle for `500 ms` switches to amber, flashes `Fox 1`, and plays a short lock-on chirp.
- Full-resolution shutter capture compositing the video frame + exact HUD overlay to PNG with quick shutter flash, **Save PNG**, and **Share** (`navigator.share`).
- `CAL` button to zero pitch and roll to your current holding angle.

## Install on Samsung Galaxy A26
1. Open the GitHub Pages HTTPS URL in **Chrome**.
2. Tap **⋮ → Install app** (or **Add to Home screen**).
3. Launch **HUD CAM** from your home screen and tap **`ARM CAM`**.
