@path: 'whitelist-config'
@requires: 'Administrator'
service WhitelistService {
  @cds.persistence.skip
  entity Services {
    key ID       : String(80);
    name         : String(160) not null;
    destination  : String(200) not null;
    servicePath  : String(1024) not null;
    odataVersion : String(2) enum { v2 = 'v2'; v4 = 'v4'; } not null;
    description  : String(1000);
    tags         : array of String(40);
    maxPageSize  : Integer;
  }
  type Backend { name : String; authentication : String; proxyType : String; }
  type CatalogEntry { title : String; technicalName : String; servicePath : String; odataVersion : String; }
  function backends() returns array of Backend;
  function catalog(destination : String, odataVersion : String) returns array of CatalogEntry;
  action refreshMetadata(ID : String) returns Integer;
  action clearCache() returns Integer;
}
