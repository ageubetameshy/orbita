// Aplica versão e assinatura release no android/app/build.gradle recém-gerado
// por `npx cap add android` (Capacitor 7).
//
// Por que existe: o projeto versionado NÃO inclui a pasta android/ (ela é
// gerada no GitHub Actions). O build.gradle gerado vem com versionCode 1,
// versionName "1.0" e sem signingConfigs — sem este patch o APK sairia sem
// assinatura fixa e com versão errada, e não instalaria por cima do 1.0.13.
//
// Uso: node tools/patch-android.js
// Idempotente: se o arquivo já estiver corrigido, não muda nada.
//
// A assinatura lê android/keystore.properties, criado pelo workflow a partir
// dos secrets do GitHub. Sem esse arquivo, o build release segue sem
// assinatura (Gradle usa a debug) em vez de quebrar.
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = 'android/app/build.gradle';
let src = readFileSync(FILE, 'utf8');

function replaceOnce(needle, replacement, label) {
  if (!src.includes(needle)) {
    throw new Error(`patch-android: não achei "${label}" em ${FILE}`);
  }
  src = src.replace(needle, replacement);
}

// 1. Carregamento de keystore.properties, logo após o apply plugin.
if (!src.includes('keystorePropertiesFile')) {
  replaceOnce(
    "apply plugin: 'com.android.application'\n",
    `apply plugin: 'com.android.application'\n\n` +
      `// Assinatura release: lida de keystore.properties (criado pelo workflow do\n` +
      `// GitHub Actions a partir dos secrets; nunca versionado). Sem esse arquivo,\n` +
      `// o build release fica sem assinatura e o Gradle usa a debug.\n` +
      `def keystorePropertiesFile = rootProject.file("keystore.properties")\n` +
      `def keystoreProperties = new Properties()\n` +
      `if (keystorePropertiesFile.exists()) {\n` +
      `    keystoreProperties.load(new FileInputStream(keystorePropertiesFile))\n` +
      `}\n`,
    'keystore-loader'
  );
}

// 2. Bloco signingConfigs dentro de android { ... }, antes de compileSdk.
if (!src.includes('signingConfigs {')) {
  replaceOnce(
    `    namespace "com.ageu.punchin"\n    compileSdk rootProject.ext.compileSdkVersion\n`,
    `    namespace "com.ageu.punchin"\n` +
      `    signingConfigs {\n` +
      `        release {\n` +
      `            if (keystorePropertiesFile.exists()) {\n` +
      `                keyAlias keystoreProperties['keyAlias']\n` +
      `                keyPassword keystoreProperties['keyPassword']\n` +
      `                storeFile file(keystoreProperties['storeFile'])\n` +
      `                storePassword keystoreProperties['storePassword']\n` +
      `            }\n` +
      `        }\n` +
      `    }\n` +
      `    compileSdk rootProject.ext.compileSdkVersion\n`,
    'signingConfigs'
  );
}

// 3. Versão do app (a mesma da keystore fixa, para atualizar por cima do 1.0.17).
// Regex (não valor fixo): se o android/ for gerado do zero vem 1 / "1.0"; se
// for um android/ reaproveitado de versão anterior, também sobe para 22 / 1.0.22.
src = src.replace(/versionCode \d+/, 'versionCode 22');
src = src.replace(/versionName "[^"]*"/, 'versionName "1.0.22"');

// 4. Usar a signingConfig release no buildType release.
if (!src.includes('signingConfig signingConfigs.release')) {
  replaceOnce(
    `            proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro'\n`,
    `            proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro'\n` +
      `            if (keystorePropertiesFile.exists()) {\n` +
      `                signingConfig signingConfigs.release\n` +
      `            }\n`,
    'signingConfig-release'
  );
}

writeFileSync(FILE, src);
console.log('patch-android: android/app/build.gradle atualizado (versionCode 22, versionName 1.0.22, signingConfigs release).');

// 5. Desligar o backup automático do Android no AndroidManifest.
// O manifest gerado pelo Capacitor vem com android:allowBackup="true": ao
// desinstalar e instalar de novo, o Android restaura os dados do app
// (incluindo a empresa já configurada) e o app abre direto no Hoje, sem
// passar pela tela inicial "Sua empresa". Com allowBackup="false" nada é
// restaurado: na primeira abertura não há empresa
// (DEFAULT_SETTINGS.companyName é vazio) e a tela de configuração aparece.
// Idempotente: se já estiver false, não muda nada.
const MANIFEST = 'android/app/src/main/AndroidManifest.xml';
let manifest = readFileSync(MANIFEST, 'utf8');
if (manifest.includes('android:allowBackup="true"')) {
  manifest = manifest.replace('android:allowBackup="true"', 'android:allowBackup="false"');
  writeFileSync(MANIFEST, manifest);
  console.log('patch-android: AndroidManifest atualizado (allowBackup=false).');
} else if (!manifest.includes('android:allowBackup="false"')) {
  throw new Error('patch-android: não achei android:allowBackup em ' + MANIFEST);
} else {
  console.log('patch-android: AndroidManifest já estava com allowBackup=false.');
}

// 6. Permissão de localização (1.0.22): o botão "Obter localização" usa o
// plugin @capacitor/geolocation, mas o AndroidManifest do plugin vem vazio
// (sem ACCESS_FINE_LOCATION/ACCESS_COARSE_LOCATION) — sem essas permissões
// no manifest do app, o Android nega a leitura e o botão não faz nada.
// Idempotente: só insere a permissão que ainda não existir.
let manifestLoc = readFileSync(MANIFEST, 'utf8');
const appTag = manifestLoc.match(/\n(\s*)<application/);
if (!appTag) {
  throw new Error('patch-android: não achei <application> em ' + MANIFEST);
}
const indent = appTag[1];
let locChanged = false;
for (const perm of ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION']) {
  if (!manifestLoc.includes(perm)) {
    manifestLoc = manifestLoc.replace(
      `\n${indent}<application`,
      `\n${indent}<uses-permission android:name="${perm}" />\n${indent}<application`,
    );
    locChanged = true;
  }
}
if (locChanged) {
  writeFileSync(MANIFEST, manifestLoc);
  console.log('patch-android: permissões de localização adicionadas ao AndroidManifest.');
} else {
  console.log('patch-android: permissões de localização já estavam no AndroidManifest.');
}
