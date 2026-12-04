// Estas pruebas solo usan las funciones puras del script; no se conectan a ninguna base de datos.

import {
  Catalogo,
  FilaDatos,
  leerArgumentos,
  normNumero,
  normSiglas,
  planificar,
  resumir,
} from "./vincular-articulos-temas";

function catalogo(): Catalogo {
  return {
    leyPorSiglas: new Map([
      ["LGSS", { id: "ley-lgss", nombre: "LGSS", siglas: "LGSS" }],
      ["EBEP", { id: "ley-ebep", nombre: "TREBEP", siglas: "EBEP" }],
      ["LOTCU", { id: "ley-lotcu", nombre: "LO 2/1982", siglas: "LOTCU" }], // la app guarda las siglas en mayúsculas
      [
        "VARIAS",
        { id: "ley-varias", nombre: "Con dos activas", siglas: "VARIAS" },
      ],
      ["SINV", { id: "ley-sinv", nombre: "Sin versión", siglas: "SINV" }],
    ]),
    versionesActivas: new Map([
      ["ley-lgss", [{ id: "v-lgss", leyId: "ley-lgss", version: "1.0" }]],
      ["ley-ebep", [{ id: "v-ebep", leyId: "ley-ebep", version: "2.0" }]],
      ["ley-lotcu", [{ id: "v-lotcu", leyId: "ley-lotcu", version: "1.0" }]],
      [
        "ley-varias",
        [
          { id: "v1", leyId: "ley-varias", version: "1" },
          { id: "v2", leyId: "ley-varias", version: "2" },
        ],
      ],
    ]),
    articulos: new Map([
      [
        "v-lgss",
        new Map([
          ["144", ["a144"]],
          ["206 bis", ["a206b"]],
          ["único", ["u1", "u2"]],
        ]),
      ],
      ["v-ebep", new Map([["49", ["a49"]]])],
      ["v-lotcu", new Map([["2", ["c2"]]])],
    ]),
    temas: new Map([
      [31, [{ id: "t31", numero: 31, titulo: "T31", activo: true }]],
      [29, [{ id: "t29", numero: 29, titulo: "T29", activo: true }]],
      [
        7,
        [
          { id: "t7a", numero: 7, titulo: "T7", activo: true },
          { id: "t7b", numero: 7, titulo: "T7 bis", activo: true },
        ],
      ],
    ]),
    existentes: new Set(["t29|a144"]),
  };
}

describe("normalización", () => {
  it("siglas en mayúsculas y sin espacios; números sin mayúsculas ni espacios de más", () => {
    expect(normSiglas(" LOTCu ")).toBe("LOTCU");
    expect(normNumero(" 206  Bis ")).toBe("206 bis");
    expect(normNumero("Regla 21")).toBe("regla 21");
  });
});

describe("planificar", () => {
  const filas: FilaDatos[] = [
    {
      tema: 31,
      siglas: "LGSS",
      ley: "",
      articulos: ["144", "206 bis", "999", "único", "144"],
    },
    { tema: 29, siglas: "LGSS", ley: "", articulos: ["144"] },
    { tema: 31, siglas: "EBEP", ley: "", articulos: ["49"] },
    { tema: 34, siglas: "LGP", ley: "", articulos: ["1"] },
    { tema: 31, siglas: "LOTCu", ley: "", articulos: ["2"] },
    { tema: 31, siglas: "CE", ley: "", articulos: ["41"] },
    { tema: 31, siglas: "VARIAS", ley: "", articulos: ["1"] },
    { tema: 31, siglas: "SINV", ley: "", articulos: ["1"] },
    { tema: 7, siglas: "EBEP", ley: "", articulos: ["49"] },
  ];
  const planes = planificar(filas, catalogo());
  const r = (tema: number, siglas: string, numero: string) =>
    planes
      .filter(
        (p) => p.tema === tema && p.siglas === siglas && p.numero === numero,
      )
      .map((p) => p.resultado);

  it("crea solo lo que falta y con el artículo de la versión activa", () => {
    expect(r(31, "LGSS", "144")).toEqual(["crear", "repetido_en_datos"]);
    expect(
      planes.find((p) => p.tema === 31 && p.numero === "206 bis"),
    ).toMatchObject({ resultado: "crear", temaId: "t31", articuloId: "a206b" });
    expect(r(31, "EBEP", "49")).toEqual(["crear"]);
    expect(r(31, "LOTCu", "2")).toEqual(["crear"]); // siglas con minúscula en el Excel
  });

  it("no duplica lo que ya está vinculado", () => {
    expect(r(29, "LGSS", "144")).toEqual(["ya_vinculado"]);
  });

  it("no vincula nada dudoso", () => {
    expect(r(31, "LGSS", "999")).toEqual(["articulo_no_existe"]);
    expect(r(31, "LGSS", "único")).toEqual(["articulo_repetido_en_version"]);
    expect(r(34, "LGP", "1")).toEqual(["tema_no_existe"]);
    expect(r(31, "CE", "41")).toEqual(["ley_no_existe"]);
    expect(r(31, "VARIAS", "1")).toEqual(["varias_versiones_activas"]);
    expect(r(31, "SINV", "1")).toEqual(["sin_version_activa"]);
    expect(r(7, "EBEP", "49")).toEqual(["tema_repetido"]);
    for (const p of planes.filter(
      (x) =>
        x.resultado !== "crear" &&
        x.resultado !== "ya_vinculado" &&
        x.resultado !== "repetido_en_datos",
    )) {
      expect(p.articuloId).toBeUndefined();
    }
  });

  it("resume por resultado y por tema", () => {
    const s = resumir(planes);
    expect(s.total).toBe(planes.length);
    expect(s.porResultado.crear).toBe(4);
    expect(s.porTema[29]).toEqual({ ya_vinculado: 1 });
  });
});

describe("argumentos", () => {
  it("sin oposición solo lista las oposiciones", () => {
    expect(leerArgumentos(["--aplicar"]).modo).toBe("oposiciones");
    expect(leerArgumentos(["--comprobar"]).modo).toBe("oposiciones");
    expect(leerArgumentos(["--leyes"]).modo).toBe("leyes");
    expect(leerArgumentos(["--respaldo-ley=RGPD"]).modo).toBe("respaldo");
    expect(leerArgumentos(["--restaurar-ley=r.json", "--bd=db"])).toMatchObject(
      { modo: "restaurar", restaurarLey: "r.json" },
    );
    expect(leerArgumentos(["--preparar-leyes"]).modo).toBe("oposiciones");
    expect(leerArgumentos(["--preparar-leyes", "--oposicion=x"]).modo).toBe(
      "preparar",
    );
    expect(
      leerArgumentos([
        "--preparar-leyes",
        "--oposicion=x",
        "--aplicar",
        "--bd=db",
      ]).modo,
    ).toBe("preparar-aplicar");
  });
  it("modos y opciones", () => {
    expect(leerArgumentos(["--comprobar", "--oposicion=x"])).toMatchObject({
      modo: "comprobar",
      oposicionId: "x",
    });
    expect(
      leerArgumentos(["--simulacion", "--oposicion=x", "--anyo=2026"]),
    ).toMatchObject({ modo: "simulacion", anyo: 2026 });
    expect(
      leerArgumentos(["--aplicar", "--oposicion=x", "--anyo=2026", "--bd=db"]),
    ).toMatchObject({ modo: "aplicar", bd: "db" });
    expect(leerArgumentos(["--revertir=r.json", "--bd=db"])).toMatchObject({
      modo: "revertir",
      registro: "r.json",
    });
  });
});
