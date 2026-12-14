# Swift Sport OBD

Dark-mode OBD-II dashboard for Android. Talks to any ELM327-compatible adapter over **classic Bluetooth (SPP)** or **Wi-Fi (TCP, default 192.168.0.10:35000)**.

## Get the APK

**Option A – GitHub (no tools to install):** create a new GitHub repo, upload this folder's contents, open *Actions > Build APK > Run workflow*. Download `SwiftSportOBD-apk` from the finished run, unzip, copy `SwiftSportOBD.apk` to the phone and open it (allow "install unknown apps").

**Option B – Android Studio:** *File > Open* this folder, let Gradle sync, then *Build > Build APK(s)*. Output: `app/build/outputs/apk/debug/app-debug.apk`.

**Option C – command line** (JDK 17 + Android SDK 34 + Gradle 8.9): `gradle assembleDebug`.

## Using it
1. Plug the adapter in, ignition ON (engine running gives the most data).
2. Bluetooth: pair the adapter in Android settings first (PIN 1234 / 0000), then *Choose paired adapter*. Wi-Fi: join the adapter's Wi-Fi, then *Connect over Wi-Fi*.
3. *Try demo mode* runs a simulated car, no hardware needed.

## What is covered
Live: RPM, load, throttle, coolant / intake / ambient / oil temp, MAF, MAP, barometric, boost (MAP - baro), timing advance, fuel trims, O2 voltages, AFR/lambda, fuel rail pressure, fuel level, catalyst temps, EGR, battery voltage, speed, distance since clear / with MIL.
Diagnostics: MIL state, stored / pending / permanent DTCs with descriptions, freeze frame, clear codes, readiness monitors, VIN / ECU name / calibration ID, share report.

**Not part of generic OBD-II** (shown as N/A): knock retard, ABS wheel speeds, brake pressure, SRS/airbag, transmission temp / gear / lock-up, TPMS, hybrid HV battery. These sit on other modules with Suzuki-specific requests. Add them in *Settings > Custom PIDs* (header, request, reply prefix, formula) once you know the request for your ECU. Sensors the ECU does not report are shown as N/A automatically.

## Layout
- `app/src/main/assets/www/` – the whole UI + protocol layer (HTML/CSS/JS)
- `app/src/main/java/.../ObdBridge.java` – Bluetooth/Wi-Fi socket bridge
- `tests/test_protocol.js` – `node tests/test_protocol.js` runs the ELM327/PID/DTC logic against a simulated ECU
- `app/src/main/assets/www/img/logo.svg` – the "Swift Sport" wordmark; replace with your own logo file if you like

Bluetooth Low Energy-only adapters (some OBDLink CX / Vgate iCar Pro BLE) are not supported; use a classic-Bluetooth or Wi-Fi ELM327.
