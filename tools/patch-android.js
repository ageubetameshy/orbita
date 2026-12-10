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
// for um android/ reaproveitado de versão anterior, também sobe para 19 / 1.0.19.
src = src.replace(/versionCode \d+/, 'versionCode 19');
src = src.replace(/versionName "[^"]*"/, 'versionName "1.0.19"');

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
console.log('patch-android: android/app/build.gradle atualizado (versionCode 19, versionName 1.0.19, signingConfigs release).');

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

// 6. Filtro de intent para o retorno do login com Google (backup no Drive).
// O login abre no navegador do sistema e o Google volta para o app pelo
// endereço com o esquema reverso do Client ID Android
// (com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4:/oauth2redirect);
// sem este filtro o Android não entrega o retorno ao app e o login nunca
// conclui. O MainActivity já é singleTask (padrão do Capacitor), então o
// retorno chega por onNewIntent e o plugin @capacitor/app emite
// "appUrlOpen". Idempotente: se o filtro já existir, não muda nada.
const OAUTH_FILTER = `            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4" />
            </intent-filter>
`;
if (!manifest.includes('android:scheme="com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4"')) {
  const launcherFilter = `            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
`;
  if (!manifest.includes(launcherFilter)) {
    throw new Error('patch-android: não achei o intent-filter do launcher em ' + MANIFEST);
  }
  manifest = manifest.replace(launcherFilter, launcherFilter + OAUTH_FILTER);
  writeFileSync(MANIFEST, manifest);
  console.log('patch-android: AndroidManifest atualizado (filtro de intent do login Google).');
} else {
  console.log('patch-android: AndroidManifest já tinha o filtro de intent do login Google.');
}
