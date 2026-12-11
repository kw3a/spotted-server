# Contar islas

Datos para llenar un problema en el formulario **Nueva oferta → 3. Problemas**.
Cada bloque se copia tal cual en el campo indicado.

## Nombre del problema

```text
Contar islas
```

## Enunciado

```text
Se tiene un mapa rectangular de R filas y C columnas. Cada celda es tierra ('#') o agua ('.').

Una isla es un grupo de celdas de tierra conectadas horizontal o verticalmente (no en diagonal). Cuenta cuántas islas hay en el mapa.

Entrada:
- La primera línea contiene dos enteros R y C (1 ≤ R, C ≤ 30).
- Las siguientes R líneas contienen exactamente C caracteres cada una, '#' o '.'.

Salida:
- Un único entero: la cantidad de islas.

Notas:
- Dos celdas que solo se tocan en diagonal pertenecen a islas distintas.
- Puede no haber ninguna isla; en ese caso la respuesta es 0.
```

## Límites

- **Límite de tiempo:** 1000 ms
- **Límite de memoria:** 100 MB

## Ejemplos (2) — visibles para el postulante

### Ejemplo 1

Entrada:

```text
4 5
##..#
#...#
..#..
....#
```

Salida esperada:

```text
4
```

### Ejemplo 2

Entrada:

```text
3 3
#.#
.#.
#.#
```

Salida esperada:

```text
5
```

## Casos de prueba (10) — ocultos, definen el puntaje

### Caso 1

_mapa de ejemplo con 4 islas._

Entrada:

```text
4 5
##..#
#...#
..#..
....#
```

Salida esperada:

```text
4
```

### Caso 2

_celdas que solo se tocan en diagonal → 5 islas separadas._

Entrada:

```text
3 3
#.#
.#.
#.#
```

Salida esperada:

```text
5
```

### Caso 3

_solo agua → 0._

Entrada:

```text
3 4
....
....
....
```

Salida esperada:

```text
0
```

### Caso 4

_mapa de 1×1 con tierra._

Entrada:

```text
1 1
#
```

Salida esperada:

```text
1
```

### Caso 5

_30×30 todo tierra → 1 sola isla grande._

Entrada:

```text
30 30
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
##############################
```

Salida esperada:

```text
1
```

### Caso 6

_tablero de ajedrez 10×10 → 50 islas (ninguna conectada)._

Entrada:

```text
10 10
#.#.#.#.#.
.#.#.#.#.#
#.#.#.#.#.
.#.#.#.#.#
#.#.#.#.#.
.#.#.#.#.#
#.#.#.#.#.
.#.#.#.#.#
#.#.#.#.#.
.#.#.#.#.#
```

Salida esperada:

```text
50
```

### Caso 7

_serpiente de 29×30 → 1 isla muy larga (castiga recursión profunda mal hecha)._

Entrada:

```text
29 30
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
.............................#
##############################
#.............................
##############################
```

Salida esperada:

```text
1
```

### Caso 8

_mapa aleatorio de 20×25._

Entrada:

```text
20 25
...#.#..#...#.##.....#.#.
##.##..##......#....##..#
.....##..####.#.#.##.#.##
#.....#..#.#......#....#.
..#####....##.#....##....
#.....##.#.###.##....#..#
..##...#####.##.......#..
.#...#......#.#...#....#.
.#.###.####....#..#....#.
###.#....####......#.##.#
.....###.##.#..#...#.....
...##.#.#...###....###.#.
..#....#.###.....#.##....
.#.##.....#.##..####.#.#.
.#.#..###..##....#...#..#
....###...##.........##.#
.....##..#...#....#..#.#.
#......#....#...#...#.##.
..#.......####..##.....#.
#.###.#.#.#.#.....###..##
```

Salida esperada:

```text
61
```

### Caso 9

_una sola fila con tramos separados → 5._

Entrada:

```text
1 19
#.##.###.####.#####
```

Salida esperada:

```text
5
```

### Caso 10

_mapa aleatorio de 30×30._

Entrada:

```text
30 30
#..........#.##....#....##.#..
#.....###..###.##.##..#...####
###..##..#.#####..#.#.#..#.##.
###...####..####.#.#....#...##
###.####.#.##....#.....####...
#..#...#..####.#...##.###.##.#
###.#..#..#.#..#.##.##...#.#.#
.#.#...#.##.###..##..####.#..#
.####.#..##.#.###.##.#..###.#.
#..####..#.#####...#.##.###.#.
#.###.#....##.##.#.#.##.#.##.#
.####.#..#..#.#.###..#........
...#####..#.###.#..#.....##.##
.#.#...#.#...#....##....#..###
##...#.#.#####.#..#.#..###.#..
###..###.##..#.###..#..#...##.
#.#.#.#.###...##.#.#....##..#.
....#.#....####..#.....#......
#.....#...##.##......########.
.##.##.#####.##.#....##..#.#.#
#....##.##.#..##.#.###..#..##.
#.##..#.###..####.#....###..##
.#.#..#.#...##.#..#....###..##
###.##.#....##....#..#...##..#
#.#..#.#.##.##.#.###..#.##.#..
....##...#...#.##.##.###....#.
.##...#....##.####..#..#.#....
##...##.#..######.###.###.###.
###..###...#..##..#.#########.
####.#.#.#..#..#####..###..#..
```

Salida esperada:

```text
60
```

## Solución de referencia

Recorre el mapa; cada vez que encuentres una celda de tierra sin visitar, suma una isla y marca toda su región con DFS/BFS (con pila explícita para evitar recursión profunda). O(R·C).

Verificada en el Judge0 local con 100 MB y 1000 ms en C++, Python, Java, JavaScript, Go y Rust: todos los casos dan *Accepted*.

### C++

```cpp
#include <bits/stdc++.h>
using namespace std;
int main() {
    int r, c;
    cin >> r >> c;
    vector<string> g(r);
    for (auto &row : g) cin >> row;
    int islands = 0;
    for (int i = 0; i < r; i++)
        for (int j = 0; j < c; j++) {
            if (g[i][j] != '#') continue;
            islands++;
            stack<pair<int, int>> st;
            st.push({i, j});
            g[i][j] = '.';
            while (!st.empty()) {
                int y = st.top().first, x = st.top().second;
                st.pop();
                int dy[] = {1, -1, 0, 0}, dx[] = {0, 0, 1, -1};
                for (int k = 0; k < 4; k++) {
                    int ny = y + dy[k], nx = x + dx[k];
                    if (ny >= 0 && ny < r && nx >= 0 && nx < c && g[ny][nx] == '#') {
                        g[ny][nx] = '.';
                        st.push({ny, nx});
                    }
                }
            }
        }
    cout << islands << "\n";
}
```

### Python

```python
r, c = map(int, input().split())
g = [list(input().strip()) for _ in range(r)]
islands = 0
for i in range(r):
    for j in range(c):
        if g[i][j] != '#':
            continue
        islands += 1
        stack = [(i, j)]
        g[i][j] = '.'
        while stack:
            y, x = stack.pop()
            for ny, nx in ((y + 1, x), (y - 1, x), (y, x + 1), (y, x - 1)):
                if 0 <= ny < r and 0 <= nx < c and g[ny][nx] == '#':
                    g[ny][nx] = '.'
                    stack.append((ny, nx))
print(islands)
```
