# Verificación en campo con Supabase

Esta guía es para quien administra ForestAlert y no programa. Sirve para que el
mapa deje de ser solo de consulta y el equipo pueda marcar cada foco de calor.

Sin estos pasos el mapa sigue igual que siempre: no aparece el botón Entrar ni
los estados.

Hay tres papeles. El **visitante**, que no entra con cuenta, ve el estado y el
historial de cada foco y no cambia nada. El **coordinador** asigna un foco a un
funcionario (el foco pasa a *En proceso*) y puede cambiar cualquier estado. El
**funcionario** solo cierra los focos que le asignaron, con uno de tres resultados:
*Falsa alarma*, *Otro fuego* o *Incendio forestal*.

Al cerrar un foco, quien está en el sitio puede añadir una **foto** y su **posición
GPS** con la precisión que da el teléfono. Si no hay señal, la verificación se guarda
en el teléfono y se envía sola cuando vuelve la conexión (sección 9). La foto y la
posición solo las ven las cuentas con rol: dicen dónde estuvo una persona y cuándo.

*Falsa alarma* y *Otro fuego* salen de la lista de activas y van a sus propias
capas del mapa, apagadas hasta que alguien las encienda en la pestaña Mapa.
*Incendio forestal* se queda en el mapa, con el borde verde.
Si nadie ha tocado un foco, se muestra como *Pendiente*.

El estado se guarda por día y por lugar (coordenadas redondeadas). Cuando el
mapa se actualiza con datos nuevos, la marca no se pierde.

## 1. Crear el proyecto

1. Entre en [supabase.com](https://supabase.com) y cree una cuenta.
2. **New project**. Elija un nombre, una contraseña de la base de datos (guárdela)
   y una región cercana. Espere a que termine de crearse.
3. No comparta la contraseña de la base ni la clave que Supabase llama
   **service_role**. Esa clave no va en el mapa.

## 2. Crear las tablas y el depósito de fotos

Son dos archivos y van en este orden.

1. En el proyecto, abra **SQL Editor** → **New query**.
2. Abra en este repositorio el archivo
   `supabase/migrations/20261203180000_verificacion.sql`, copie **todo** su
   contenido y péguelo en el editor.
3. Pulse **Run**. Debe terminar sin error (puede decir *Success*).
4. Abra otra consulta nueva (**New query**) y repita con el archivo
   `supabase/migrations/20261204150000_verificacion_campo.sql`. Este crea la tabla
   de observaciones de campo, la función que guarda una verificación con su foto y
   su posición, y el depósito privado de fotos `verificacion-fotos` (hasta 2 MB por
   foto, JPEG o WebP) con sus reglas.
5. Si más adelante vuelve a pegar cualquiera de los dos, puede ejecutarse otra vez
   sin dañar lo que ya hay.

Para comprobar el depósito, abra **Storage**: debe aparecer `verificacion-fotos`
marcado como privado (*Private*). No lo cambie a público: las fotos se ven en el mapa
con enlaces firmados que caducan en una hora.

Si el segundo archivo se detiene con *must be owner of table objects*, es que
alguien añadió una línea `alter table storage.objects`: Supabase no la permite
desde abril de 2025. El archivo del repositorio no la tiene; vuelva a copiarlo tal cual.

## 3. Nombrar a la primera persona coordinadora

En una consulta nueva del mismo editor SQL, cambie el correo y ejecute:

```sql
select public.preparar_cuenta_inicial('ana@su-organizacion.org');
```

Use el correo real de quien va a coordinar. Esa orden solo funciona aquí, en
el editor de Supabase: el mapa no puede nombrar al primer coordinador.

Si esa persona ya había entrado al mapa antes de esta orden, ejecútela igual:
le pone el papel de coordinador.

## 4. Permitir el correo

1. **Authentication** → **Sign In / Providers** → **Email**: déjelo activado.
2. Para entrar con contraseña sin esperar un correo de confirmación, desactive
   **Confirm email**. Si lo deja activo, cada persona debe abrir el mensaje
   antes de poder entrar.
3. **Authentication** → **URL Configuration**:
   - **Site URL**: `https://psforestal-rgb.github.io/ForestAlert/`
   - **Redirect URLs**: añada la misma dirección.
     Si prueba el mapa en su ordenador, añada también `http://localhost:8000/`
     (o el puerto que use).

El enlace mágico del mapa vuelve a esa dirección. Si no está en la lista,
Supabase lo rechaza.

## 5. Poner la dirección y la clave en el mapa

1. En Supabase abra **Project Settings** (el engranaje) → **API**.
2. Copie **Project URL** y la clave **anon** / **public**.
   No copie **service_role**.
3. En GitHub abra este repositorio → archivo `site/supabase-config.js` → lápiz
   para editar. Déjelo así, con sus datos:

```javascript
window.FORESTALERT_SUPABASE = {
  url: "https://abcdefgh.supabase.co",
  anonKey: "eyJhbGciOi...clave anon...",
};
```

4. Guarde el archivo en la rama `main` (el botón verde *Commit changes*).

La clave anónima está hecha para ir en la página: cualquiera puede verla.
Quien puede escribir lo deciden las reglas del paso 2, no esa clave.

Al guardar el archivo, GitHub vuelve a generar el mapa. Puede tardar unos
minutos. Hasta entonces la página publicada sigue sin el botón Entrar.

## 6. La coordinadora entra

1. Abra el mapa publicado.
2. Pulse **Entrar**.
3. Escriba el mismo correo del paso 3, una contraseña de al menos 6 caracteres
   y, si quiere, su nombre. Pulse **Crear cuenta**.
4. Si en el paso 4 dejó la confirmación activada, abra el correo y vuelva al mapa.
5. El botón pasa a mostrar su nombre. En **Cuenta** debe decir que es coordinador.

## 7. Invitar a los funcionarios

1. Con la sesión de la coordinadora, abra **Cuenta**.
2. En **Invitar**, escriba el correo y deje el rol **Funcionario**. Pulse
   **Preparar cuenta**.
3. Dígale a esa persona que abra el mapa, pulse **Entrar** y use **Crear cuenta**
   o **Enviarme un enlace** con ese mismo correo.

Quien cree una cuenta sin estar invitado puede entrar, pero el mapa le dirá que
no tiene rol y no podrá cambiar estados. La coordinadora puede invitarle después
con el mismo correo.

Para añadir otra persona coordinadora, elija el rol **Coordinador** al invitar.
Siempre tiene que quedar al menos una.

## 8. Cómo se usa en el mapa

1. Toque un foco de calor (punto naranja) o, en la lista, **Ver estado**.
2. La coordinadora elige un funcionario y pulsa **Asignar**. El foco pasa a
   *En proceso* y se le dibuja un anillo azul. Asignar y volver a *Pendiente*
   necesitan conexión.
3. Esa persona entra con su cuenta, abre el mismo foco y elige el resultado.
   Puede escribir una nota y añadir la evidencia de campo (sección 9). El
   historial muestra quién cambió qué y cuándo.
4. En las pestañas Activas, Incendios y Mapa se puede filtrar por
   *Pendiente*, *En proceso* e *Incendio forestal*.
5. Para volver a ver una falsa alarma o un otro fuego, en la pestaña **Mapa**
   encienda la capa **Falsas alarmas** u **Otros fuegos**.

Los botones de esta parte miden al menos 44 píxeles para poder usarlos con el dedo.

## 9. Foto, posición GPS y trabajo sin conexión

En la ventana del foco, debajo del resultado, está **Evidencia de campo**. Es
opcional y se guarda junto con la verificación.

**📷 Tomar foto** abre la cámara del teléfono; **🖼️ Elegir de la galería** sirve
para una foto que ya tomó con la aplicación de cámara. Antes de subirla, el mapa la
reduce a 1600 píxeles de lado y la vuelve a guardar en JPEG: así pesa unos cientos
de KB en lugar de varios MB y pierde los datos EXIF del archivo original (entre
ellos el modelo del teléfono y la posición que la cámara haya grabado). La
posición que cuenta es la que se registra con el botón siguiente.

**📍 Registrar mi posición** lee el GPS durante unos segundos, hasta 20, y se
queda con la lectura más precisa; si llega a ±15 m se detiene antes. Muestra la
precisión y la distancia en línea recta al foco. Si la precisión pasa de ±100 m,
o si está a más de 2 km del foco, lo advierte para que vuelva a medir en un claro
o confirme que es el sitio. Recuerde que un foco VIIRS representa un píxel de unos
375 m, así que unos cientos de metros de diferencia son normales.

Cada verificación se guarda **primero en el teléfono** y después se envía. Si no
hay conexión, la ventana dice *Sin conexión: quedó guardada en este teléfono*, el
foco muestra la etiqueta *sin enviar* y la franja de arriba cuenta cuántas esperan.
El envío se hace solo cuando el teléfono recupera la conexión, al volver a abrir el
mapa y cada minuto mientras está abierto. No hace falta reintentar a mano, aunque
en **Cuenta** está la lista de envíos pendientes con **Reintentar ahora** y
**Descartar** (descartar pide dos toques).

Para trabajar sin señal, abra el mapa y entre con su cuenta **antes** de salir,
con conexión: así el teléfono guarda la página, su sesión y los estados de los
focos. Sin conexión, el mapa usa esa sesión guardada para registrar; el envío
espera a que la sesión vuelva a ser válida. Si se cerró la sesión o caducó del
todo, la franja pide entrar de nuevo y las verificaciones siguen guardadas.

La hora que queda registrada es la de la observación en el sitio, aunque el envío
llegue horas después; el servidor rechaza horas futuras o de hace más de 30 días.

Quién ve qué: los visitantes siguen viendo el estado, la nota y el historial. Las
fotos y las posiciones (sección **Observaciones de campo** de cada foco) solo las
ven las cuentas de coordinador o funcionario. Las observaciones no se pueden editar
ni borrar desde el mapa: son el registro de lo que se vio. Si hubiera que retirar
una foto, se hace desde **Storage** en Supabase con la cuenta de administración.

El plan gratuito de Supabase incluye 1 GB de almacenamiento de archivos y 5 GB de
transferencia al mes. Con fotos de 200 a 600 KB caben unas 2000 a 5000. En
**Project Settings** → **Usage** se ve cuánto se lleva. Los proyectos gratuitos se
pausan tras una semana sin actividad; se reanudan desde el panel de Supabase.

## Si algo no cuadra

Si no aparece **Entrar**, el archivo `site/supabase-config.js` sigue vacío o el
mapa aún no se republicó.

Si dice «Correo o contraseña incorrectos», use **Crear cuenta** la primera vez, o
**Enviarme un enlace**.

Si entra pero dice que «aún no tiene un rol», la coordinadora debe invitar ese
correo (paso 7) y la persona debe recargar el mapa.

Si el enlace del correo no abre el mapa, falta la dirección en **Redirect URLs**
(paso 4).

Si no deja asignar, tiene que haber al menos un funcionario invitado, y hay que
elegir su nombre.

Si un funcionario no puede cerrar un foco, es porque solo cierra los que le
asignaron. La coordinadora puede cambiar cualquiera.

Si al guardar dice «Falta aplicar en Supabase la migración
20261204150000_verificacion_campo.sql», falta el segundo archivo del paso 2.

Si una verificación queda como «No se aceptó», lea el motivo en **Cuenta**. Lo
habitual es que la coordinadora haya reasignado o reabierto el foco mientras el
funcionario estaba sin conexión. Ese envío se puede descartar; la coordinadora
decide si el foco se vuelve a asignar.

Si el botón de posición dice «Permiso de ubicación denegado», active la ubicación
para el navegador en los ajustes del teléfono y para el sitio en el propio navegador.

Para apagar la verificación, vacíe otra vez `url` y `anonKey` y guarde el archivo.
El mapa vuelve a funcionar como antes. Lo ya anotado en Supabase no se borra.
