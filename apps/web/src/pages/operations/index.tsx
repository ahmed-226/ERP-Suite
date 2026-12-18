import {
  Alert,
  App,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InventoryReservation, PurchaseRequisition, ReorderSuggestion } from '@erp/shared';
import { usePermission } from '@/auth/usePermission';
import { PageHeader } from '@/components/PageHeader';
import { data } from '@/data/client';
import { isDataError } from '@/data/errors';
import { formatMoney, formatQuantity } from '@/lib/format';

interface ReceiptValues {
  productId: string;
  warehouseId: string;
  quantity: number;
  unitCost: number;
  requisitionId?: string;
}

interface IssueValues {
  productId: string;
  warehouseId: string;
  quantity: number;
  reservationId?: string;
}

interface ReservationValues {
  productId: string;
  warehouseId: string;
  quantity: number;
}

interface ReturnValues {
  kind: 'CUSTOMER' | 'SUPPLIER';
  originalTransactionId: string;
  quantity: number;
  disposition?: 'GOOD' | 'QUARANTINE';
}

interface QuarantineValues {
  action: 'quarantine' | 'release' | 'writeOff';
  productId: string;
  warehouseId: string;
  quantity: number;
  reason?: string;
}

interface RuleValues {
  productId: string;
  warehouseId: string;
  reorderPoint: number;
  targetQuantity?: number | null;
  leadTimeDays?: number;
}

interface TransferValues {
  productId: string;
  fromWarehouseId: string;
  toWarehouseId: string;
  quantity: number;
}

interface AdjustmentValues {
  productId: string;
  warehouseId: string;
  quantityDelta: number;
  reason: string;
}

/** Shared product/warehouse selects for the operation forms. */
function useMasterOptions() {
  const productsQ = useQuery({ queryKey: ['products'], queryFn: () => data.products.list() });
  const warehousesQ = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => data.warehouses.list(),
  });
  return {
    productOptions: (productsQ.data ?? []).map((p) => ({
      value: p.productId,
      label: `${p.sku} — ${p.name}`,
    })),
    warehouseOptions: (warehousesQ.data ?? []).map((w) => ({
      value: w.warehouseId,
      label: `${w.code} — ${w.name}`,
    })),
  };
}

function useInvalidateInventory() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['stock'] });
    void queryClient.invalidateQueries({ queryKey: ['movements'] });
    void queryClient.invalidateQueries({ queryKey: ['inventory-valuation'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    void queryClient.invalidateQueries({ queryKey: ['reservations'] });
    void queryClient.invalidateQueries({ queryKey: ['returns'] });
    void queryClient.invalidateQueries({ queryKey: ['reorder-suggestions'] });
    void queryClient.invalidateQueries({ queryKey: ['purchase-requisitions'] });
    void queryClient.invalidateQueries({ queryKey: ['reorder-rules'] });
  };
}

function errorMessage(error: unknown): string {
  return isDataError(error) ? error.message : 'The operation failed';
}

function ReceiptForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<ReceiptValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();
  const watchedProduct = Form.useWatch('productId', form);
  const watchedWarehouse = Form.useWatch('warehouseId', form);
  const requisitionsQ = useQuery({
    queryKey: ['purchase-requisitions', 'OPEN'],
    queryFn: () => data.inventory.purchaseRequisitions('OPEN'),
  });
  const requisitionOptions = (requisitionsQ.data ?? [])
    .filter(
      (r) =>
        (!watchedProduct || r.productId === watchedProduct) &&
        (!watchedWarehouse || r.warehouseId === watchedWarehouse),
    )
    .map((r) => ({
      value: r.requisitionId,
      label: `${r.sku} — ${r.quantityReceived}/${r.quantity} received`,
    }));

  const receipt = useMutation({
    mutationFn: (values: ReceiptValues) =>
      data.inventory.receipt({
        productId: values.productId,
        warehouseId: values.warehouseId,
        quantity: values.quantity,
        unitCost: values.unitCost,
        referenceId: values.requisitionId ?? null,
      }),
    onSuccess: () => {
      message.success('Goods received and posted to the ledger');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<ReceiptValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
      <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
        <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
      </Form.Item>
      <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
        <Select placeholder="Warehouse" options={warehouseOptions} />
      </Form.Item>
      <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
        <InputNumber min={1} precision={0} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="unitCost" label="Unit cost" rules={[{ required: true, message: 'Enter a unit cost' }]}>
        <InputNumber min={0} step={0.01} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="requisitionId" label="Purchase requisition (optional)">
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="Receive against an open requisition"
          options={requisitionOptions}
        />
      </Form.Item>
      <Button type="primary" loading={receipt.isPending} onClick={() => form.submit()}>
        Receive goods
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Posts a balanced journal entry (debit Inventory, credit Accounts Payable).
      </Typography.Paragraph>
      {receipt.isError ? <Alert type="error" showIcon message={errorMessage(receipt.error)} /> : null}
    </Form>
  );
}

function IssueForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<IssueValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();
  const watchedProduct = Form.useWatch('productId', form);
  const watchedWarehouse = Form.useWatch('warehouseId', form);
  const reservationsQ = useQuery({
    queryKey: ['reservations', { status: 'ACTIVE' }],
    queryFn: () => data.inventory.reservations({ status: 'ACTIVE' }),
  });
  const reservationOptions = (reservationsQ.data ?? [])
    .filter(
      (r) =>
        (!watchedProduct || r.productId === watchedProduct) &&
        (!watchedWarehouse || r.warehouseId === watchedWarehouse),
    )
    .map((r) => ({
      value: r.reservationId,
      label: `${r.sku} — ${r.remainingQuantity} remaining`,
    }));

  const issue = useMutation({
    mutationFn: (values: IssueValues) =>
      data.inventory.issue({
        productId: values.productId,
        warehouseId: values.warehouseId,
        quantity: values.quantity,
        reservationId: values.reservationId ?? null,
      }),
    onSuccess: () => {
      message.success('Goods issued and posted to the ledger');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<IssueValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
      <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
        <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
      </Form.Item>
      <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
        <Select placeholder="Warehouse" options={warehouseOptions} />
      </Form.Item>
      <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
        <InputNumber min={1} precision={0} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="reservationId" label="Fulfil reservation (optional)">
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="Issue against reserved stock"
          options={reservationOptions}
        />
      </Form.Item>
      <Button type="primary" loading={issue.isPending} onClick={() => form.submit()}>
        Issue goods
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Limited to available stock (on hand − reserved − quarantined) unless fulfilling a reservation;
        posts debit COGS, credit Inventory at the product's weighted-average cost.
      </Typography.Paragraph>
      {issue.isError ? <Alert type="error" showIcon message={errorMessage(issue.error)} /> : null}
    </Form>
  );
}

function TransferForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<TransferValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();

  const transfer = useMutation({
    mutationFn: (values: TransferValues) =>
      data.inventory.transfer({
        productId: values.productId,
        fromWarehouseId: values.fromWarehouseId,
        toWarehouseId: values.toWarehouseId,
        quantity: values.quantity,
      }),
    onSuccess: () => {
      message.success('Stock transferred');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<TransferValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
      <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
        <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
      </Form.Item>
      <Form.Item name="fromWarehouseId" label="From warehouse" rules={[{ required: true, message: 'Select the source' }]}>
        <Select placeholder="Source" options={warehouseOptions} />
      </Form.Item>
      <Form.Item
        name="toWarehouseId"
        label="To warehouse"
        rules={[
          { required: true, message: 'Select the destination' },
          ({ getFieldValue }) => ({
            validator(_, value) {
              if (!value || value !== getFieldValue('fromWarehouseId')) return Promise.resolve();
              return Promise.reject(new Error('Destination must differ from the source'));
            },
          }),
        ]}
      >
        <Select placeholder="Destination" options={warehouseOptions} />
      </Form.Item>
      <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
        <InputNumber min={1} precision={0} style={{ width: '100%' }} />
      </Form.Item>
      <Button type="primary" loading={transfer.isPending} onClick={() => form.submit()}>
        Transfer
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Records a paired TRANSFER_OUT / TRANSFER_IN movement; no GL entry.
      </Typography.Paragraph>
      {transfer.isError ? <Alert type="error" showIcon message={errorMessage(transfer.error)} /> : null}
    </Form>
  );
}

function AdjustmentForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<AdjustmentValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();

  const adjust = useMutation({
    mutationFn: (values: AdjustmentValues) =>
      data.inventory.adjust({
        productId: values.productId,
        warehouseId: values.warehouseId,
        quantityDelta: values.quantityDelta,
        reason: values.reason,
      }),
    onSuccess: () => {
      message.success('Stock adjusted');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<AdjustmentValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
      <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
        <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
      </Form.Item>
      <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
        <Select placeholder="Warehouse" options={warehouseOptions} />
      </Form.Item>
      <Form.Item
        name="quantityDelta"
        label="Quantity delta (negative to reduce)"
        rules={[{ required: true, message: 'Enter a non-zero delta' }]}
      >
        <InputNumber style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="reason" label="Reason" rules={[{ required: true, message: 'Give a reason' }]}>
        <Input.TextArea rows={2} maxLength={500} placeholder="e.g. Damaged in storage" />
      </Form.Item>
      <Button type="primary" loading={adjust.isPending} onClick={() => form.submit()}>
        Apply adjustment
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Corrections only — the delta cannot drive stock negative and is valued at the product's weighted-average cost.
      </Typography.Paragraph>
      {adjust.isError ? <Alert type="error" showIcon message={errorMessage(adjust.error)} /> : null}
    </Form>
  );
}

function ReservationForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<ReservationValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();

  const reservationsQ = useQuery({
    queryKey: ['reservations', { status: 'ACTIVE' }],
    queryFn: () => data.inventory.reservations({ status: 'ACTIVE' }),
  });

  const create = useMutation({
    mutationFn: (values: ReservationValues) => data.inventory.createReservation(values),
    onSuccess: () => {
      message.success('Stock reserved');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const release = useMutation({
    mutationFn: (reservationId: string) => data.inventory.releaseReservation(reservationId),
    onSuccess: () => {
      message.success('Reservation released');
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const columns: ColumnsType<InventoryReservation> = [
    { title: 'SKU', dataIndex: 'sku', width: 130 },
    { title: 'Warehouse', dataIndex: 'warehouseCode', width: 120 },
    {
      title: 'Remaining',
      dataIndex: 'remainingQuantity',
      width: 110,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Fulfilled',
      dataIndex: 'fulfilledQuantity',
      width: 110,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'By',
      dataIndex: 'createdByName',
      width: 140,
    },
    {
      title: '',
      width: 110,
      render: (_: unknown, row) => (
        <Button
          size="small"
          loading={release.isPending}
          onClick={() => release.mutate(row.reservationId)}
        >
          Release
        </Button>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={24} style={{ width: '100%' }}>
      <Form<ReservationValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
        <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
          <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
        </Form.Item>
        <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
          <Select placeholder="Warehouse" options={warehouseOptions} />
        </Form.Item>
        <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
          <InputNumber min={1} precision={0} style={{ width: '100%' }} />
        </Form.Item>
        <Button type="primary" loading={create.isPending} onClick={() => form.submit()}>
          Reserve stock
        </Button>
        <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
          Reserved units leave the available pool and can only be issued by fulfilling this reservation.
        </Typography.Paragraph>
        {create.isError ? <Alert type="error" showIcon message={errorMessage(create.error)} /> : null}
      </Form>
      <Table<InventoryReservation>
        rowKey="reservationId"
        loading={reservationsQ.isLoading}
        columns={columns}
        dataSource={reservationsQ.data ?? []}
        pagination={false}
        locale={{ emptyText: 'No active reservations' }}
      />
    </Space>
  );
}

function ReturnForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<ReturnValues>();
  const invalidate = useInvalidateInventory();
  const kind = Form.useWatch('kind', form) ?? 'CUSTOMER';

  const movementsQ = useQuery({
    queryKey: ['movements', { movementType: kind === 'CUSTOMER' ? 'SALES_ISSUE' : 'GOODS_RECEIPT' }],
    queryFn: () =>
      data.inventory.movements({ movementType: kind === 'CUSTOMER' ? 'SALES_ISSUE' : 'GOODS_RECEIPT' }),
  });

  const create = useMutation({
    mutationFn: (values: ReturnValues) =>
      data.inventory.createReturn({
        kind: values.kind,
        originalTransactionId: values.originalTransactionId,
        quantity: values.quantity,
        disposition: values.kind === 'CUSTOMER' ? (values.disposition ?? 'GOOD') : undefined,
      }),
    onSuccess: () => {
      message.success('Return posted');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<ReturnValues>
      form={form}
      layout="vertical"
      style={{ maxWidth: 460 }}
      initialValues={{ kind: 'CUSTOMER', disposition: 'GOOD' }}
    >
      <Form.Item name="kind" label="Return type" rules={[{ required: true }]}>
        <Select
          options={[
            { value: 'CUSTOMER', label: 'Customer return (against a sales issue)' },
            { value: 'SUPPLIER', label: 'Supplier return (against a goods receipt)' },
          ]}
        />
      </Form.Item>
      <Form.Item
        name="originalTransactionId"
        label="Original movement"
        rules={[{ required: true, message: 'Select the original movement' }]}
      >
        <Select
          showSearch
          optionFilterProp="label"
          placeholder="Select the movement being returned against"
          options={(movementsQ.data ?? []).map((m) => ({
            value: m.transactionId,
            label: `${m.sku} · ${m.warehouseCode} · ${formatQuantity(m.quantity)} @ ${formatMoney(m.unitCost)}`,
          }))}
        />
      </Form.Item>
      <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
        <InputNumber min={1} precision={0} style={{ width: '100%' }} />
      </Form.Item>
      {kind === 'CUSTOMER' ? (
        <Form.Item name="disposition" label="Disposition">
          <Select
            options={[
              { value: 'GOOD', label: 'Good — back to available stock' },
              { value: 'QUARANTINE', label: 'Quarantine — inspect before reuse' },
            ]}
          />
        </Form.Item>
      ) : null}
      <Button type="primary" loading={create.isPending} onClick={() => form.submit()}>
        Post return
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Valued at the original movement's cost. Customer returns credit COGS; supplier returns debit
        Accounts Payable.
      </Typography.Paragraph>
      {create.isError ? <Alert type="error" showIcon message={errorMessage(create.error)} /> : null}
    </Form>
  );
}

function QuarantineForm() {
  const { message } = App.useApp();
  const [form] = Form.useForm<QuarantineValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();

  const act = useMutation({
    mutationFn: (values: QuarantineValues) => {
      const input = {
        productId: values.productId,
        warehouseId: values.warehouseId,
        quantity: values.quantity,
        reason: values.reason ?? null,
      };
      if (values.action === 'release') return data.inventory.releaseQuarantine(input);
      if (values.action === 'writeOff') return data.inventory.writeOffQuarantine(input);
      return data.inventory.quarantine(input);
    },
    onSuccess: (_data, values) => {
      message.success(
        values.action === 'release'
          ? 'Released back to available stock'
          : values.action === 'writeOff'
            ? 'Damaged stock written off'
            : 'Moved to quarantine',
      );
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  return (
    <Form<QuarantineValues>
      form={form}
      layout="vertical"
      style={{ maxWidth: 460 }}
      initialValues={{ action: 'quarantine' }}
    >
      <Form.Item name="action" label="Action" rules={[{ required: true }]}>
        <Select
          options={[
            { value: 'quarantine', label: 'Quarantine available stock' },
            { value: 'release', label: 'Release quarantine → available' },
            { value: 'writeOff', label: 'Write off quarantined (damaged)' },
          ]}
        />
      </Form.Item>
      <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
        <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
      </Form.Item>
      <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
        <Select placeholder="Warehouse" options={warehouseOptions} />
      </Form.Item>
      <Form.Item name="quantity" label="Quantity" rules={[{ required: true, message: 'Enter a quantity' }]}>
        <InputNumber min={1} precision={0} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="reason" label="Reason (optional)">
        <Input.TextArea rows={2} maxLength={500} placeholder="e.g. Suspected water damage" />
      </Form.Item>
      <Button type="primary" loading={act.isPending} onClick={() => form.submit()}>
        Apply
      </Button>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, fontSize: 12 }}>
        Quarantined units are excluded from available stock. Writing off expenses their value
        (debit Operating Expenses, credit Inventory).
      </Typography.Paragraph>
      {act.isError ? <Alert type="error" showIcon message={errorMessage(act.error)} /> : null}
    </Form>
  );
}

function ReorderTab() {
  const { message } = App.useApp();
  const [form] = Form.useForm<RuleValues>();
  const { productOptions, warehouseOptions } = useMasterOptions();
  const invalidate = useInvalidateInventory();

  const suggestionsQ = useQuery({
    queryKey: ['reorder-suggestions'],
    queryFn: () => data.inventory.reorderSuggestions(),
  });
  const requisitionsQ = useQuery({
    queryKey: ['purchase-requisitions'],
    queryFn: () => data.inventory.purchaseRequisitions(),
  });

  const createRequisition = useMutation({
    mutationFn: (s: ReorderSuggestion) =>
      data.inventory.createPurchaseRequisition({
        productId: s.productId,
        warehouseId: s.warehouseId,
        quantity: s.suggestedQuantity,
        source: 'REORDER_SUGGESTION',
      }),
    onSuccess: () => {
      message.success('Purchase requisition raised');
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const cancel = useMutation({
    mutationFn: (requisitionId: string) => data.inventory.cancelPurchaseRequisition(requisitionId),
    onSuccess: () => {
      message.success('Requisition cancelled');
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const saveRule = useMutation({
    mutationFn: (values: RuleValues) =>
      data.inventory.upsertReorderRule({
        productId: values.productId,
        warehouseId: values.warehouseId,
        reorderPoint: values.reorderPoint,
        targetQuantity: values.targetQuantity ?? null,
        leadTimeDays: values.leadTimeDays ?? 7,
      }),
    onSuccess: () => {
      message.success('Reorder rule saved');
      form.resetFields();
      invalidate();
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const suggestionColumns: ColumnsType<ReorderSuggestion> = [
    { title: 'SKU', dataIndex: 'sku', width: 140 },
    { title: 'Warehouse', dataIndex: 'warehouseCode', width: 120 },
    {
      title: 'Available',
      dataIndex: 'quantityAvailable',
      width: 100,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Reorder point',
      dataIndex: 'reorderPoint',
      width: 120,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Demand (30d)',
      dataIndex: 'recentDemandQuantity',
      width: 120,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Suggested',
      dataIndex: 'suggestedQuantity',
      width: 110,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Est. cost',
      dataIndex: 'estimatedCost',
      width: 120,
      align: 'right',
      render: (value: number) => formatMoney(value),
    },
    {
      title: '',
      width: 170,
      render: (_: unknown, row) => (
        <Button
          size="small"
          loading={createRequisition.isPending}
          onClick={() => createRequisition.mutate(row)}
        >
          Create requisition
        </Button>
      ),
    },
  ];

  const requisitionColumns: ColumnsType<PurchaseRequisition> = [
    { title: 'SKU', dataIndex: 'sku', width: 140 },
    { title: 'Warehouse', dataIndex: 'warehouseCode', width: 120 },
    {
      title: 'Quantity',
      dataIndex: 'quantity',
      width: 100,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Received',
      dataIndex: 'quantityReceived',
      width: 100,
      align: 'right',
      render: (value: number) => formatQuantity(value),
    },
    {
      title: 'Source',
      dataIndex: 'source',
      width: 170,
      render: (value: PurchaseRequisition['source']) =>
        value === 'REORDER_SUGGESTION' ? 'Reorder suggestion' : 'Manual',
    },
    {
      title: 'Status',
      dataIndex: 'status',
      width: 110,
      render: (value: PurchaseRequisition['status']) => (
        <Tag color={value === 'FULFILLED' ? 'green' : value === 'CANCELLED' ? 'default' : 'orange'}>
          {value}
        </Tag>
      ),
    },
    {
      title: '',
      width: 110,
      render: (_: unknown, row) =>
        row.status === 'OPEN' ? (
          <Button size="small" loading={cancel.isPending} onClick={() => cancel.mutate(row.requisitionId)}>
            Cancel
          </Button>
        ) : null,
    },
  ];

  return (
    <Space direction="vertical" size={24} style={{ width: '100%' }}>
      <div>
        <Typography.Title level={5}>Reorder suggestions</Typography.Title>
        <Table<ReorderSuggestion>
          rowKey={(r) => `${r.productId}|${r.warehouseId}`}
          loading={suggestionsQ.isLoading}
          columns={suggestionColumns}
          dataSource={suggestionsQ.data ?? []}
          pagination={false}
          locale={{ emptyText: 'No buckets at or below their reorder point' }}
        />
      </div>
      <div>
        <Typography.Title level={5}>Purchase requisitions</Typography.Title>
        <Table<PurchaseRequisition>
          rowKey="requisitionId"
          loading={requisitionsQ.isLoading}
          columns={requisitionColumns}
          dataSource={requisitionsQ.data ?? []}
          pagination={false}
          locale={{ emptyText: 'No purchase requisitions yet' }}
        />
      </div>
      <div>
        <Typography.Title level={5}>Reorder rule (per product / warehouse)</Typography.Title>
        <Form<RuleValues> form={form} layout="vertical" style={{ maxWidth: 460 }}>
          <Form.Item name="productId" label="Product" rules={[{ required: true, message: 'Select a product' }]}>
            <Select showSearch optionFilterProp="label" placeholder="Product" options={productOptions} />
          </Form.Item>
          <Form.Item name="warehouseId" label="Warehouse" rules={[{ required: true, message: 'Select a warehouse' }]}>
            <Select placeholder="Warehouse" options={warehouseOptions} />
          </Form.Item>
          <Form.Item name="reorderPoint" label="Reorder point" rules={[{ required: true, message: 'Enter the reorder point' }]}>
            <InputNumber min={0} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="targetQuantity" label="Target quantity (order-up-to, optional)">
            <InputNumber min={0} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="leadTimeDays" label="Lead time days">
            <InputNumber min={0} max={365} precision={0} style={{ width: '100%' }} placeholder="7" />
          </Form.Item>
          <Button type="primary" loading={saveRule.isPending} onClick={() => form.submit()}>
            Save rule
          </Button>
          {saveRule.isError ? <Alert type="error" showIcon message={errorMessage(saveRule.error)} /> : null}
        </Form>
      </div>
    </Space>
  );
}

export default function InventoryOperationsPage() {
  const can = usePermission();

  if (!can('inventory:write')) {
    return (
      <>
        <PageHeader title="Inventory Operations" subtitle="Receipt, issue, transfer and adjustment." />
        <Alert
          type="info"
          showIcon
          message="Read-only access"
          description="Inventory operations require the inventory:write permission."
        />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Inventory Operations"
        subtitle="Every operation updates stock, appends to the movement ledger, and (where applicable) posts a journal entry."
      />
      <Card>
        <Tabs
          items={[
            { key: 'receipt', label: 'Goods Receipt', children: <ReceiptForm /> },
            { key: 'issue', label: 'Sales Issue', children: <IssueForm /> },
            { key: 'reservation', label: 'Reservations', children: <ReservationForm /> },
            { key: 'return', label: 'Returns', children: <ReturnForm /> },
            { key: 'quarantine', label: 'Quarantine', children: <QuarantineForm /> },
            { key: 'reorder', label: 'Reorder', children: <ReorderTab /> },
            { key: 'transfer', label: 'Transfer', children: <TransferForm /> },
            { key: 'adjustment', label: 'Adjustment', children: <AdjustmentForm /> },
          ]}
        />
      </Card>
    </>
  );
}
