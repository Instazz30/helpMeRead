"""Offline issuer. Only the public export belongs on the management host."""
import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import getpass
import hashlib
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import warnings

from cryptography import x509
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization as ser
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

import tailnet
from gateway import require, Invalid

PEM = ser.Encoding.PEM
CLIENT = ExtendedKeyUsageOID.CLIENT_AUTH


def now():
    return datetime.now(timezone.utc).replace(microsecond=0)


def subject(name):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])


def build(name, public, issuer, days, ca=False):
    start = now()
    return (x509.CertificateBuilder().subject_name(subject(name)).issuer_name(issuer)
            .public_key(public).serial_number(x509.random_serial_number())
            .not_valid_before(start-timedelta(minutes=5)).not_valid_after(start+timedelta(days=days))
            .add_extension(x509.BasicConstraints(ca=ca, path_length=0 if ca else None), True)
            .add_extension(x509.KeyUsage(not ca, False, False, False, False, ca, ca, False, False), True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(public), False))


def initialize(home, password):
    require(len(password) >= 16, "use a long offline passphrase")
    home.mkdir(mode=0o700)
    key = ec.generate_private_key(ec.SECP384R1())
    name = "HMR device CA"
    ca = build(name, key.public_key(), subject(name), 1825, True).sign(key, hashes.SHA384())
    encrypted = key.private_bytes(PEM, ser.PrivateFormat.PKCS8, ser.BestAvailableEncryption(password))
    with closing(sqlite3.connect(home/"issuer.db")) as db, db:
        db.execute("CREATE TABLE authority (certificate BLOB, encrypted BLOB)")
        db.execute("""CREATE TABLE devices (serial TEXT PRIMARY KEY, name TEXT, address TEXT,
                    fingerprint BLOB UNIQUE, certificate BLOB, revoked INTEGER)""")
        for field in ("name","address"):
            db.execute(f"CREATE UNIQUE INDEX active_{field} ON devices({field}) WHERE revoked IS NULL")
        db.execute("INSERT INTO authority VALUES (?,?)",(ca.public_bytes(PEM),encrypted))


@contextmanager
def transaction(home, password):
    path = home/"issuer.db"
    for item in (home,path):
        require(not item.is_symlink() and item.stat().st_uid==os.geteuid()
                and not item.stat().st_mode & 0o077, "private issuer directory and database required")
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=rw", uri=True)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        cert, encrypted = db.execute("SELECT certificate,encrypted FROM authority").fetchone()
        ca = x509.load_pem_x509_certificate(cert)
        key = ser.load_pem_private_key(encrypted, password)
        require(ca.public_key()==key.public_key(), "issuer mismatch")
        yield db, ca, key


def cancel(db, name, serial):
    result = db.execute("UPDATE devices SET revoked=? WHERE name=? AND serial=? AND revoked IS NULL",
                        (int(now().timestamp()),name,serial))
    require(result.rowcount==1, "stale or inactive certificate")


def lookup(db, name):
    row = db.execute("SELECT certificate FROM devices WHERE name=? AND revoked IS NULL",(name,)).fetchone()
    require(row, "no unrevoked certificate for this alias")
    cert = x509.load_pem_x509_certificate(row[0])
    return f"{cert.serial_number:X}",cert.not_valid_after_utc


def issue(db, ca, key, name, address, request, digest, previous=None):
    require(tailnet.label(name), "invalid device alias")
    tailnet.node(address)
    csr = x509.load_pem_x509_csr(request)
    require(csr.is_signature_valid and hashlib.sha256(csr.public_bytes(ser.Encoding.DER)).hexdigest()==digest.lower(),
            "verify CSR signature and SHA-256 with device owner")
    public = csr.public_key()
    require((isinstance(public,rsa.RSAPublicKey) and public.key_size>=2048)
            or (isinstance(public,ec.EllipticCurvePublicKey) and public.curve.name in ("secp256r1","secp384r1")),
            "use RSA 2048+ or P-256/P-384")
    require(ca.not_valid_before_utc<=now() and now()+timedelta(days=181)<ca.not_valid_after_utc,
            "renew issuer before signing")
    if previous:
        cancel(db,name,previous)
    # No subject, SAN, extensions or CA privileges are copied from a request.
    cert = (build(name,public,ca.subject,180)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca.public_key()),False)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(IPv4Address(address))]),False)
            .add_extension(x509.ExtendedKeyUsage([CLIENT]),False).sign(key,hashes.SHA384()))
    fingerprint = hashlib.sha256(public.public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo)).digest()
    db.execute("INSERT INTO devices VALUES (?,?,?,?,?,NULL)",
               (f"{cert.serial_number:X}",name,address,fingerprint,cert.public_bytes(PEM)))
    require(db.execute("SELECT count(*) FROM devices WHERE revoked IS NULL").fetchone()[0]<=128,
            "too many active devices")


def export(db, ca, key, destination):
    require(not os.path.lexists(destination), "export to a new directory")
    start = now()
    require(ca.not_valid_before_utc<=start<ca.not_valid_after_utc, "issuer not valid")
    crl = (x509.CertificateRevocationListBuilder().issuer_name(ca.subject).last_update(start)
           .next_update(min(start+timedelta(days=30),ca.not_valid_after_utc)))
    rows, bundle = [], bytearray()
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp)
        (stage/"clients").mkdir(mode=0o700)
        for serial,name,address,raw,revoked in db.execute(
                "SELECT serial,name,address,certificate,revoked FROM devices ORDER BY name,serial"):
            cert = x509.load_pem_x509_certificate(raw)
            cert.verify_directly_issued_by(ca)
            require(tailnet.label(name) and cert.subject==subject(name) and serial==f"{cert.serial_number:X}",
                    "issuer history mismatch")
            if revoked is not None:
                item = (x509.RevokedCertificateBuilder().serial_number(cert.serial_number)
                        .revocation_date(datetime.fromtimestamp(revoked,timezone.utc)).build())
                crl = crl.add_revoked_certificate(item)
            elif start<cert.not_valid_after_utc:
                rows.append({"address":address, "serial":serial})
                bundle.extend(raw)
                (stage/"clients"/(name+".crt")).write_bytes(raw)
        (stage/"device-ca.crt").write_bytes(ca.public_bytes(PEM))
        (stage/"device-crl.pem").write_bytes(crl.sign(key,hashes.SHA384()).public_bytes(PEM))
        (stage/"device-certs.pem").write_bytes(bundle)
        (stage/"devices.json").write_text(json.dumps(rows,indent=2)+"\n")
        stage.rename(destination)
    return len(rows)


def verify_bundle(certs, enrolled, approvals):
    """Verify the signed roster against the actual mTLS and approval inputs."""
    ca = x509.load_pem_x509_certificate((certs/"device-ca.crt").read_bytes())
    crl = x509.load_pem_x509_crl((certs/"device-crl.pem").read_bytes())
    time = now()
    require(ca.not_valid_before_utc<=time<ca.not_valid_after_utc and
            ca.extensions.get_extension_for_class(x509.BasicConstraints).value==x509.BasicConstraints(True,0),
            "invalid device authority")
    require(crl.issuer==ca.subject and crl.is_signature_valid(ca.public_key())
            and crl.next_update_utc and crl.last_update_utc<=time<crl.next_update_utc,
            "invalid or expired device CRL")
    names = {item["address"]:item["name"] for item in approvals["devices"]}
    found = {}
    nearest = min(ca.not_valid_after_utc, crl.next_update_utc)
    for cert in x509.load_pem_x509_certificates((certs/"device-certs.pem").read_bytes()):
        cert.verify_directly_issued_by(ca)
        ext = cert.extensions.get_extension_for_class
        addresses = ext(x509.SubjectAlternativeName).value.get_values_for_type(x509.IPAddress)
        require(len(addresses)==1 and isinstance(addresses[0],IPv4Address), "device IP required")
        ip = str(addresses[0])
        require(ip not in found and ip in names and cert.subject==subject(names[ip])
                and cert.not_valid_before_utc<=time<cert.not_valid_after_utc
                and not ext(x509.BasicConstraints).value.ca
                and list(ext(x509.ExtendedKeyUsage).value)==[CLIENT]
                and crl.get_revoked_certificate_by_serial_number(cert.serial_number) is None,
                "invalid, expired or revoked device")
        found[ip] = f"{cert.serial_number:X}"
        nearest = min(nearest,cert.not_valid_after_utc)
    require(found==enrolled, "device inventory mismatch")
    return nearest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("home",type=Path)
    actions = parser.add_subparsers(dest="action",required=True)
    actions.add_parser("init")
    actions.add_parser("status").add_argument("name")
    for command in ("issue","renew","revoke"):
        op = actions.add_parser(command)
        op.add_argument("name")
        if command!="issue":
            op.add_argument("serial")
        if command!="revoke":
            op.add_argument("address")
            op.add_argument("csr",type=Path)
            op.add_argument("sha256")
    actions.add_parser("export").add_argument("destination",type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    require(sys.stdin.isatty(), "use a private interactive terminal")
    warnings.simplefilter("error",getpass.GetPassWarning)
    password = getpass.getpass("Offline issuer passphrase: ").encode()
    if args.action=="init":
        require(password==getpass.getpass("Confirm passphrase: ").encode(), "passphrases differ")
        initialize(args.home,password)
    else:
        with transaction(args.home,password) as (db,ca,key):
            if args.action=="status":
                require(sys.stdout.isatty(),"show certificate reference only in a private terminal")
                serial,expiry = lookup(db,args.name)
                print("Unrevoked serial",serial,"expires",expiry.isoformat())
            elif args.action=="revoke":
                cancel(db,args.name,args.serial)
            elif args.action=="export":
                count = export(db,ca,key,args.destination)
                print("Active devices:",count)
            else:
                issue(db,ca,key,args.name,args.address,args.csr.read_bytes(),args.sha256,
                      getattr(args,"serial",None))
    print("Offline operation complete. No server or network changes.")


if __name__=="__main__":
    try:
        main()
    except (ValueError,TypeError,OSError,sqlite3.Error,InvalidSignature,UnsupportedAlgorithm,EOFError,getpass.GetPassWarning) as error:
        print(str(error) if isinstance(error,Invalid) else "Issuer operation failed. Check inputs and ledger.",
              file=sys.stderr)
        sys.exit(2)
