'use strict';

/**
 * Test-Server, der eine S7 nachbildet: DB mit verschachteltem Struct (Elemente als eigene Knoten),
 * Arrays, ein Struct nur als Paket (BuildInfo), ein schreibgeschützter Wert.
 */
const { OPCUAServer, Variant, DataType, VariantArrayType, StatusCodes, nodesets, makeAccessLevelFlag, OPCUACertificateManager } = require('node-opcua');

async function startMockServer(port) {
    const server = new OPCUAServer({
        port,
        hostname: '127.0.0.1',
        nodeset_filename: [nodesets.standard, require('node:path').join(__dirname, 'udt.xml')],
        maxConnectionsPerEndpoint: 10,
        // Zertifikats-Anmeldung: im Test jedes Benutzer-Zertifikat annehmen
        userCertificateManager: new OPCUACertificateManager({
            rootFolder: require('node:path').join(require('node:os').tmpdir(), `opcua-struct-test-users-${port}`),
            automaticallyAcceptUnknownCertificate: true,
        }),
    });
    await server.initialize();
    const space = server.engine.addressSpace;
    const ns = space.getOwnNamespace();
    const data = {};

    const folder = (parent, name) => ns.addObject({ organizedBy: parent, browseName: name });
    const cpu = folder(space.rootFolder.objects, 'CPU');
    const dbs = folder(cpu, 'DataBlocksGlobal');
    const db = folder(dbs, 'DB_Test');

    const variable = (parent, name, dataType, value, extra = {}) => {
        const key = `${parent.browseName.name}.${name}`;
        data[key] = value;
        const array = Array.isArray(value);
        const v = ns.addVariable({
            componentOf: parent,
            browseName: name,
            nodeId: `s=${key}`,
            dataType,
            valueRank: array ? 1 : -1,
            arrayDimensions: array ? [value.length] : null,
            accessLevel: makeAccessLevelFlag(extra.readOnly ? 'CurrentRead' : 'CurrentRead | CurrentWrite'),
            userAccessLevel: makeAccessLevelFlag(extra.readOnly ? 'CurrentRead' : 'CurrentRead | CurrentWrite'),
            minimumSamplingInterval: 50,
            value: {
                get: () => new Variant({
                    dataType: DataType[dataType],
                    arrayType: array ? VariantArrayType.Array : VariantArrayType.Scalar,
                    value: data[key],
                }),
                set: variant => {
                    data[key] = array ? Array.from(variant.value) : variant.value;
                    return StatusCodes.Good;
                },
            },
        });
        data[`${key}#node`] = v;
        return v;
    };

    variable(db, 'Gesamt_F', 'Double', 49.98);
    variable(db, 'Fest', 'Int32', 7, { readOnly: true });
    variable(db, 'Name', 'String', 'Linie 1');
    // Struct "Motor": Elemente als eigene Knoten, darin ein weiteres Struct
    const motor = variable(db, 'Motor', 'Int32', 0);
    motor.setDescription && motor.setDescription('Pumpenmotor');
    variable(motor, 'Drehzahl', 'Double', 1450).setDescription('Istdrehzahl in 1/min');
    variable(motor, 'Strom', 'Float', 3.5);
    const grenzen = variable(motor, 'Grenzen', 'Int32', 0);
    variable(grenzen, 'Min', 'Int16', -5);
    variable(grenzen, 'Aktiv', 'Boolean', true);
    // Eigenschaft (kein Datenpunkt)
    ns.addVariable({ propertyOf: motor, browseName: 'Kommentar', dataType: 'String', value: { get: () => new Variant({ dataType: DataType.String, value: 'x' }) } });
    // Array als ein Knoten. Fester Wert statt get/set, damit der Server Schreiben mit Index-Bereich selbst anwendet.
    data.werte = ns.addVariable({
        componentOf: db,
        browseName: 'Werte',
        nodeId: 's=DB_Test.Werte',
        dataType: 'Int16',
        valueRank: 1,
        arrayDimensions: [4],
        minimumSamplingInterval: 50,
        accessLevel: makeAccessLevelFlag('CurrentRead | CurrentWrite'),
        userAccessLevel: makeAccessLevelFlag('CurrentRead | CurrentWrite'),
        value: new Variant({ dataType: DataType.Int16, arrayType: VariantArrayType.Array, value: [1, 2, 3, 4] }),
    });
    // Struct nur als Paket (Standard-Datentyp BuildInfo)
    const info = space.findDataType('BuildInfo');
    const buildInfo = space.constructExtensionObject(info, {
        productUri: 'urn:test', manufacturerName: 'Muster', productName: 'P1', softwareVersion: '1.0', buildNumber: '42',
        buildDate: new Date('2026-01-02T03:04:05Z'),
    });
    ns.addVariable({
        componentOf: db,
        browseName: 'Paket',
        nodeId: 's=DB_Test.Paket',
        dataType: info,
        minimumSamplingInterval: 50,
        value: { get: () => new Variant({ dataType: DataType.ExtensionObject, value: data.paket || buildInfo }) },
    });
    data.paket = buildInfo;
    data.makeBuildInfo = patch => space.constructExtensionObject(info, { ...buildInfo.toJSON(), ...patch });

    // eigener Struct-Typ (wie ein UDT der S7), Server liefert ihn nur als Paket
    const udtNs = space.getNamespaceIndex('urn:test:udt');
    const udt = space.findDataType('PumpenDaten', udtNs);
    data.pumpe = space.constructExtensionObject(udt, { druck: 2.5, stunden: 100, stoerung: false, verlauf: [1, 2] });
    ns.addVariable({
        componentOf: db,
        browseName: 'Pumpe',
        nodeId: 's=DB_Test.Pumpe',
        dataType: udt,
        minimumSamplingInterval: 50,
        value: { get: () => new Variant({ dataType: DataType.ExtensionObject, value: data.pumpe }) },
    });

    await server.start();
    /** Meldet eine Änderung an die Abonnenten */
    const touch = key => data[`${key}#node`].touchValue();
    return { server, data, touch, url: `opc.tcp://127.0.0.1:${port}` };
}

module.exports = { startMockServer };
