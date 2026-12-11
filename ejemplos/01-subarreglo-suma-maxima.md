# Subarreglo de suma máxima

Datos para llenar un problema en el formulario **Nueva oferta → 3. Problemas**.
Cada bloque se copia tal cual en el campo indicado.

## Nombre del problema

```text
Subarreglo de suma máxima
```

## Enunciado

```text
Dada una secuencia de N números enteros, encuentra la mayor suma posible de un subarreglo contiguo y no vacío.

Un subarreglo contiguo es un tramo de elementos consecutivos de la secuencia. Por ejemplo, en [3, -1, 2] los subarreglos son [3], [-1], [2], [3, -1], [-1, 2] y [3, -1, 2].

Entrada:
- La primera línea contiene un entero N (1 ≤ N ≤ 120).
- La segunda línea contiene N enteros a1, a2, ..., aN separados por espacios (-10^9 ≤ ai ≤ 10^9).

Salida:
- Un único entero: la mayor suma de un subarreglo contiguo no vacío.

Notas:
- Si todos los números son negativos, la respuesta es el mayor de ellos (el subarreglo no puede estar vacío).
- La respuesta puede superar el rango de un entero de 32 bits; usa enteros de 64 bits.
```

## Límites

- **Límite de tiempo:** 1000 ms
- **Límite de memoria:** 100 MB

## Ejemplos (2) — visibles para el postulante

### Ejemplo 1

Entrada:

```text
9
-2 1 -3 4 -1 2 1 -5 4
```

Salida esperada:

```text
6
```

### Ejemplo 2

Entrada:

```text
5
-8 -3 -6 -2 -5
```

Salida esperada:

```text
-2
```

## Casos de prueba (10) — ocultos, definen el puntaje

### Caso 1

_subarreglo [4, -1, 2, 1] → 6 (ejemplo clásico)._

Entrada:

```text
9
-2 1 -3 4 -1 2 1 -5 4
```

Salida esperada:

```text
6
```

### Caso 2

_todos negativos → -2 (el subarreglo no puede estar vacío)._

Entrada:

```text
5
-8 -3 -6 -2 -5
```

Salida esperada:

```text
-2
```

### Caso 3

_un solo elemento._

Entrada:

```text
1
7
```

Salida esperada:

```text
7
```

### Caso 4

_todos positivos → la suma completa._

Entrada:

```text
8
3 1 4 1 5 9 2 6
```

Salida esperada:

```text
31
```

### Caso 5

_solo ceros → 0._

Entrada:

```text
4
0 0 0 0
```

Salida esperada:

```text
0
```

### Caso 6

_80 × 10^9 = 8·10^10 → falla con enteros de 32 bits._

Entrada:

```text
80
1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000 1000000000
```

Salida esperada:

```text
80000000000
```

### Caso 7

_120 valores aleatorios entre -50 y 50._

Entrada:

```text
120
-35 -10 14 15 32 -37 -22 26 29 21 3 50 23 20 43 49 48 12 46 48 25 6 -20 -50 28 -40 -36 -14 -38 7 -49 37 12 36 -10 -24 0 -18 -6 -5 -2 45 15 31 -41 42 -7 -39 21 18 -13 -14 8 -32 32 40 41 23 -11 -47 40 -3 -4 9 4 -39 1 24 20 13 -36 4 14 46 26 12 0 17 -17 3 22 11 15 16 -47 23 -22 48 -34 -44 40 16 35 -37 41 29 4 10 -32 11 -21 -35 30 39 8 36 10 41 19 -18 21 1 35 -11 20 32 14 39 11 1
```

Salida esperada:

```text
882
```

### Caso 8

_el mejor tramo está al final ([5, 6] → 11), no en los 5 aislados._

Entrada:

```text
6
5 -100 5 -100 5 6
```

Salida esperada:

```text
11
```

### Caso 9

_valores cerca de ±10^9 → 1999999998, desborda int32._

Entrada:

```text
5
-1000000000 999999999 999999999 -1000000000 1
```

Salida esperada:

```text
1999999998
```

### Caso 10

_100 valores aleatorios entre -1000 y 1000._

Entrada:

```text
100
-114 -586 -398 703 -450 -982 -933 -694 342 806 223 967 -62 645 70 898 2 -263 887 -591 -468 418 -6 -45 47 570 692 18 654 -111 142 359 858 -932 702 -406 -352 -63 877 662 -799 -103 411 467 607 970 55 -470 -73 888 976 -626 980 -129 725 490 -19 925 -869 328 -455 849 20 -242 -803 -602 530 754 -158 -701 -80 876 -972 -812 -1000 -76 189 119 909 712 -830 249 625 -593 -493 -753 271 -909 539 119 958 -451 369 551 301 -269 -684 -990 -359 361
```

Salida esperada:

```text
12815
```

## Solución de referencia

Algoritmo de Kadane, O(N): recorre la secuencia manteniendo la mejor suma que termina en la posición actual (`cur = max(x, cur + x)`) y la mejor global.

Verificada en el Judge0 local con 100 MB y 1000 ms en C++, Python, Java, JavaScript, Go y Rust: todos los casos dan *Accepted*.

### C++

```cpp
#include <bits/stdc++.h>
using namespace std;
int main() {
    int n;
    cin >> n;
    long long best = LLONG_MIN, cur = 0;
    for (int i = 0; i < n; i++) {
        long long x;
        cin >> x;
        cur = (i == 0) ? x : max(x, cur + x);
        best = max(best, cur);
    }
    cout << best << "\n";
}
```

### Python

```python
n = int(input())
a = list(map(int, input().split()))
best = cur = a[0]
for x in a[1:]:
    cur = max(x, cur + x)
    best = max(best, cur)
print(best)
```
