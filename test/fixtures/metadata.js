export const metadataV2 = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:sap="http://www.sap.com/Protocols/SAPData">
  <edmx:DataServices m:DataServiceVersion="2.0">
    <Schema Namespace="API_SALES_ORDER_SRV" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
      <EntityType Name="A_SalesOrderType" sap:label="Sales Order">
        <Key><PropertyRef Name="SalesOrder"/></Key>
        <Property Name="SalesOrder" Type="Edm.String" Nullable="false" MaxLength="10" sap:label="Sales Order"/>
        <Property Name="CreationDate" Type="Edm.DateTime" Precision="0" sap:label="Created On" sap:display-format="Date"/>
        <Property Name="LastChangeDateTime" Type="Edm.DateTimeOffset" sap:label="Last Changed"/>
        <Property Name="CreationTime" Type="Edm.Time" sap:label="Time"/>
        <Property Name="TotalNetAmount" Type="Edm.Decimal" sap:label="Net Value" sap:filterable="false"/>
        <Property Name="Notes" Type="Edm.String" sap:sortable="false"/>
        <NavigationProperty Name="to_Item" Relationship="API_SALES_ORDER_SRV.assoc_Items" FromRole="FromRole" ToRole="ToRole"/>
      </EntityType>
      <EntityType Name="A_SalesOrderItemType" sap:label="Sales Order Item">
        <Key><PropertyRef Name="SalesOrder"/><PropertyRef Name="SalesOrderItem"/></Key>
        <Property Name="SalesOrder" Type="Edm.String" Nullable="false"/>
        <Property Name="SalesOrderItem" Type="Edm.String" Nullable="false"/>
        <Property Name="RequestedDeliveryDate" Type="Edm.DateTime"/>
      </EntityType>
      <Association Name="assoc_Items">
        <End Type="API_SALES_ORDER_SRV.A_SalesOrderType" Multiplicity="1" Role="FromRole"/>
        <End Type="API_SALES_ORDER_SRV.A_SalesOrderItemType" Multiplicity="*" Role="ToRole"/>
      </Association>
      <EntityContainer Name="API_SALES_ORDER_SRV_Entities" m:IsDefaultEntityContainer="true">
        <EntitySet Name="A_SalesOrder" EntityType="API_SALES_ORDER_SRV.A_SalesOrderType"/>
        <EntitySet Name="A_SalesOrderItem" EntityType="API_SALES_ORDER_SRV.A_SalesOrderItemType"/>
        <FunctionImport Name="DangerousGet" ReturnType="Edm.String" m:HttpMethod="GET"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

export const metadataV4 = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="com.sap.gateway.srvd.orders.v0001" Alias="SAP__self" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="BaseType" Abstract="true">
        <Key><PropertyRef Name="ID"/></Key>
        <Property Name="ID" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityType Name="OrderType" BaseType="SAP__self.BaseType">
        <Property Name="CreatedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Secret" Type="Edm.String"/>
        <NavigationProperty Name="_Items" Type="Collection(SAP__self.ItemType)"/>
      </EntityType>
      <EntityType Name="ItemType">
        <Key><PropertyRef Name="ItemID"/></Key>
        <Property Name="ItemID" Type="Edm.Int32" Nullable="false"/>
      </EntityType>
      <EntityContainer Name="Container">
        <EntitySet Name="Orders" EntityType="SAP__self.OrderType">
          <NavigationPropertyBinding Path="_Items" Target="Items"/>
          <Annotation Term="SAP__capabilities.FilterRestrictions"><Record><PropertyValue Property="NonFilterableProperties"><Collection><PropertyPath>Secret</PropertyPath></Collection></PropertyValue></Record></Annotation>
        </EntitySet>
        <EntitySet Name="Items" EntityType="SAP__self.ItemType"/>
      </EntityContainer>
      <Annotations Target="SAP__self.OrderType/CreatedAt"><Annotation Term="SAP__common.Label" String="Created At"/></Annotations>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;
