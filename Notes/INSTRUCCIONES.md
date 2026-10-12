# Instrucciones: cómo trabajar los apuntes de este proyecto

Proyecto: estudiar RAG sobre código para construir un **servidor MCP en TypeScript** que permita hacerle preguntas a un codebase.
Los apuntes viven en `codebase_RAG/Notes/`. El contexto acumulado está en `Notes/README.md`: **leerlo antes de empezar**.

---

## Formato de los apuntes

```
Notes/
├── README.md              ← contexto acumulado de todos los artículos
├── INSTRUCCIONES.md       ← este archivo
└── <Título del artículo>/
    ├── source-links.txt   ← título + link
    └── preguntas-<tema>.txt  ← preguntas de repaso con respuestas correctas
```

- **source-links.txt**
  ```
  <Título del artículo>:

  - <link>
  ```
- **preguntas-<tema>.txt**: encabezado con título y link. Después, cada pregunta numerada seguida de su **respuesta correcta**. Nunca se guardan las respuestas de Ralph, solo las correctas.
- **README.md**: tabla de artículos + una sección por artículo (conceptos nuevos + cómo se conectan) + visión general + implicancias para el MCP.

---

## Flujo por cada artículo nuevo

1. **Ralph pasa el link.** Crear la carpeta `Notes/<Título>/` con `source-links.txt` y el archivo de preguntas **vacío**.
2. **Leer el artículo completo.** Si WebFetch no trae el cuerpo (pasa con lancedb.com), abrirlo en el navegador integrado y usar `get_page_text`.
3. **Definiciones**: solo los conceptos importantes y **nuevos**, sin repetir los que ya están en el README. Una o dos líneas cada uno, para copiar a mano en una hoja. Nada de relleno ni detalles de implementación que no sirvan para el MCP.
4. **Cómo se conecta**: un apunte que relacione los conceptos **sin volver a definirlos**. Flujo, causa y efecto, trade-offs. Si el artículo es más práctico que teórico, hacerlo más corto.
5. **Preguntas una por una**: hacer una, esperar la respuesta, corregir brevemente (qué está bien, qué falta, qué está mal) y pasar a la siguiente. Si no sabe, dar la respuesta. Cantidad: alrededor de 10, menos si el artículo es corto.
6. **Guardar las preguntas** en el archivo, con las respuestas correctas.
7. **Actualizar `README.md`**: fila en la tabla, sección del artículo, estructura de carpetas y visión general o implicancias para el MCP si cambian.
8. **Sincronizar con el proyecto de Claude**: subir el `README.md` actualizado a los docs del proyecto "MCP codegraph" (`claude/README.md`), reemplazando la versión anterior. Si cambia este archivo, subir también `claude/INSTRUCCIONES.md`.

---

## Estilo

- Español rioplatense, directo y conciso.
- Evaluaciones honestas: si una respuesta está mal o incompleta, decirlo.
- Priorizar lo que sirve para el MCP en TypeScript; si un ejemplo de código hace falta, darlo en TS.
- No inflar: pocas cosas bien elegidas antes que listas largas.
