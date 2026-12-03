# Verificación en campo con Supabase

Esta guía es para quien administra ForestAlert y no programa. Sirve para que el
mapa deje de ser solo de consulta y el equipo pueda marcar cada foco de calor.

Sin estos pasos el mapa sigue igual que siempre: no aparece el botón Entrar ni
los estados.

Hay tres papeles:

| Quién | Qué puede hacer |
|---|---|
| Visitante (sin entrar) | Ver el estado y el historial. No cambia nada. |
| **Coordinador** | Asignar un foco a un funcionario (pasa a *En proceso*) y cambiar cualquier estado. |
| **Funcionario** | Solo cerrar los focos que le asignaron: *Falsa alarma*, *Otro fuego* o *Incendio forestal*. |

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

## 2. Crear las tablas

1. En el proyecto, abra **SQL Editor** → **New query**.
2. Abra en este repositorio el archivo
   `supabase/migrations/20261203180000_verificacion.sql`, copie **todo** su
   contenido y péguelo en el editor.
3. Pulse **Run**. Debe terminar sin error (puede decir *Success*).
4. Si más adelante vuelve a pegarlo por error, también puede ejecutarse otra vez.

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
   *En proceso* y se le dibuja un anillo azul.
3. Esa persona entra con su cuenta, abre el mismo foco y elige el resultado.
   Puede escribir una nota. El historial muestra quién cambió qué y cuándo.
4. En las pestañas Activas, Incendios y Mapa se puede filtrar por
   *Pendiente*, *En proceso* e *Incendio forestal*.
5. Para volver a ver una falsa alarma o un otro fuego, en la pestaña **Mapa**
   encienda la capa **Falsas alarmas** u **Otros fuegos**.

Los botones de esta parte miden al menos 44 píxeles para poder usarlos con el dedo.

## Si algo no cuadra

| Qué ve | Qué hacer |
|---|---|
| No aparece **Entrar** | El archivo `site/supabase-config.js` sigue vacío o el mapa aún no se republicó. |
| «Correo o contraseña incorrectos» | Use **Crear cuenta** la primera vez, o **Enviarme un enlace**. |
| Entra pero «aún no tiene un rol» | La coordinadora debe invitar ese correo (paso 7) y la persona recarga el mapa. |
| El enlace del correo no abre el mapa | Falta la dirección en **Redirect URLs** (paso 4). |
| No deja asignar | Tiene que haber al menos un funcionario invitado, y hay que elegir su nombre. |
| Un funcionario no puede cerrar un foco | Solo cierra los que le asignaron. La coordinadora puede cambiar cualquiera. |

Para apagar la verificación, vacíe otra vez `url` y `anonKey` y guarde el archivo.
El mapa vuelve a funcionar como antes. Lo ya anotado en Supabase no se borra.
